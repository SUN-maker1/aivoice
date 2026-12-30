// computer use：真实 Windows 桌面操控（常驻 PowerShell daemon + 单次降级 + 急停/状态）。
// 性能要点：daemon 一次启动编译完 Win32/UIAutomation 类型，后续动作走 stdin/stdout JSON 行协议；
// 每条请求带 req_id 精确配对，超时直接回收 daemon 防止迟到响应串包；空闲自动退出省内存。
import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeBufferAuto } from '../common/textdecode.js'
import { encodeDataUrl } from './vision_image.js'
import { loadConfig } from '../../config.js'
import { COMPUTER_USE_PS1 } from '../../data/computer-use.ps1.js'
import { deleteMacro, getMacro, getRecentFlow, listMacros, recordMacroStep, recordRecentFlowStep, renderMacroSteps, saveMacro, startMacroRecord, stopMacroRecord } from './cuMacros.js'
import { createCuPerceptionSource, type CuPerceptionSource } from './cuPerception.js'
import { getAppRegistry, searchApps, findAmbiguousApps } from './cuAppRegistry.js'
import { locateElementByVision, refineLocateByVision } from './cuVisionLocate.js'
import { cuDecide, pickCuDecideModel, isDecideConfirmed } from '../llm/cuDecide.js'
import { providerSlotWait, providerRpm, providerReqKey } from '../../failover.js'
import { executeSendMessageSkill } from './cuSkills.js'
import { syncCuElementTable, getCuElementTableSnapshot, isKnownSelfDrawn, shouldSkipExternalReplan, cuElementsSignature, countUsefulCuItems, isUsefulCuItem, type CuElementItem } from './cuElementTable.js'
import { recordLatency } from './cuLatency.js'
import { vfsOp, findLocalFiles, journalAdd, formatCuJournalLine } from './cuVfs.js'
import { recordCuStepTrace } from './cuLoopBreaker.js'
import { buildCuFilmstrip, filmstripCoordNote } from './cuFilmstrip.js'
import type { ConfigStore } from '../../config.js'

type Cfg = Record<string, any>

/** 人工专属闸门：未登录/扫码/验证码/手机确认等需要人类凭证的界面特征（通用检测，不绑定具体软件） */
const HUMAN_GATE_RE = /(扫码登录|二维码登录|扫码|账号登录|密码登录|账密登录|自动登录|注册账号|验证码登录|短信验证|滑块验证|支付密码|请在手机|手机.{0,6}(确认|验证)|确认登录|新设备|设备锁|登录保护|安全验证)/
export function detectHumanGate(text: string): string {
  const m = HUMAN_GATE_RE.exec(String(text || ''))
  return m ? m[0] : ''
}
// 强人工闸门：只有必须人类凭证/生物/手机动作的环节才本地守候；「自动登录/确认登录」这类可点击按钮交给模型自己点，不误判空等
const STRONG_HUMAN_GATE_RE = /(扫码登录|二维码登录|扫码|短信验证|滑块验证|支付密码|登录密码|输入密码|请在手机|手机.{0,6}(确认|验证)|新设备|设备锁|登录保护|安全验证)/
export function detectStrongHumanGate(text: string): string {
  const m = STRONG_HUMAN_GATE_RE.exec(String(text || ''))
  return m ? m[0] : ''
}
function humanGateNotice(hit: string): string {
  return `\n【人工闸门 · ${hit}】当前界面出现需要人工处理的验证环节（${hit}）。请立即用本地条件等待守候用户完成（如 until(condition=登录后目标状态, timeout_ms=60000) 或 wait_for(text=主界面特征文字, timeout_ms=60000)），完成后自动继续原任务；期间不要硬闯、不要反复截图重试。`
}

export const CU_READ_ACTIONS = new Set(['screenshot', 'preview', 'apps', 'windows', 'tree', 'displays', 'ping', 'uia_read', 'find_image', 'read_text', 'wait_change', 'watch', 'watch_control', 'macro_list', 'pick_color', 'window_health', 'look', 'until', 'wait', 'wait_for', 'gate_state', 'wait_event', 'assert_text', 'vfs', 'find_file'])
export const CU_WRITE_ACTIONS = new Set([
  'click', 'move', 'type', 'key', 'clipboard', 'activate',
  'scroll', 'drag', 'window', 'launch', 'focus_app', 'uia', 'batch', 'snap', 'tile', 'macro_run',
  'hold_key', 'glide', 'human_type', 'clipboard_image', 'wechat_send', 'vision_click', 'send_message',
  'mouse_down', 'mouse_up', 'open_url',
])

const CU_ACTION_CN: Record<string, string> = {
  screenshot: '截图看屏', click: '鼠标点击', move: '移动鼠标', type: '输入文字',
  key: '按键', clipboard: '剪贴板', windows: '列窗口', activate: '激活窗口',
  tree: '读控件树', ping: '探测', displays: '显示器', scroll: '滚动',
  drag: '拖拽', window: '窗口管理', launch: '启动应用', uia: '控件操作', batch: '批量桌面操作',
  find_image: '图像模板匹配', read_text: '读取控件内容', wait_change: '等待画面变化',
  watch: '准实时感知画面', watch_control: '接管监听控制', preview: '实时预览', wechat_send: '微信发消息',
  until: '条件轮询（等到目标状态）',
  apps: '本机应用清单', focus_app: '聚焦应用', look: '视觉定位', vision_click: '视觉定位点击',
  snap: '窗口贴边布局', tile: '窗口左右分屏', macro_save: '保存操作宏', macro_run: '回放操作宏',
  macro_list: '列出操作宏', macro_delete: '删除操作宏', macro_record_start: '开始录制宏', macro_record_stop: '结束录制宏',
  hold_key: '按键长按', glide: '拟人轨迹移动', human_type: '逐字键盘输入',
  clipboard_image: '剪贴板图片', pick_color: '屏幕取色', window_health: '应用卡死检测',
  wait: '短暂等待', wait_for: '等待界面文字出现', gate_state: '登录窗口状态探测', wait_event: '窗口事件监听',
  send_message: '应用内搜索联系人并发消息', assert_text: '本地文字断言',
  vfs: '任务笔记(VFS)', find_file: '查找本地文件',
  mouse_down: '鼠标按下', mouse_up: '鼠标松开', open_url: '打开网址',
}

const CU_KNOWN_ACTIONS = new Set([
  'screenshot', 'screen', 'preview', 'click', 'move', 'type', 'key', 'clipboard', 'windows',
  'activate', 'tree', 'ping', 'displays', 'scroll', 'drag', 'window', 'launch', 'uia', 'batch',
  'find_image', 'read_text', 'wait_change', 'watch', 'watch_control', 'snap', 'tile',
  'macro_save', 'macro_run', 'macro_list', 'macro_delete', 'macro_record_start', 'macro_record_stop',
  'hold_key', 'glide', 'human_type', 'clipboard_image', 'pick_color', 'window_health', 'wechat_send',
  'apps', 'focus_app', 'look', 'vision_click', 'until', 'wait', 'wait_for', 'gate_state', 'wait_event', 'send_message', 'assert_text',
  'vfs', 'find_file', 'mouse_down', 'mouse_up', 'open_url',
])

/** 从自然语言条件里提取明确的界面文字线索（「发送成功」/"登录成功" 或短字面量），在屏幕文本里命中即免调决策模型 */
export function matchConditionLocally(condition: string, screenText: string): string | null {
  const cond = String(condition || '').trim()
  const hay = String(screenText || '').replace(/\s+/g, '')
  if (!cond || !hay) return null
  const quoted = [...cond.matchAll(/[「"“']([^」"”']{2,30})[」"”']/g)].map((m) => m[1]!.replace(/\s+/g, '')).filter(Boolean)
  for (const q of quoted) {
    if (hay.includes(q)) return q
  }
  // 无引号时只收短字面量（2~16 字且不含疑问/多分支语气），避免把「是否已完成」这类判断误当关键字
  if (!quoted.length && cond.length >= 2 && cond.length <= 16 && !/[?？吗呢是否有没有或者还是]/.test(cond)) {
    const lit = cond.replace(/^(?:等到|等待|直到|出现|显示|看到|包含|有)/, '').replace(/(?:的)?(?:字样|文字|按钮|消息|提示)$/, '').trim()
    if (lit.length >= 2 && hay.includes(lit)) return lit
  }
  return null
}

const CU_INTENT_RE = /(截图|屏幕|看屏|桌面|窗口|控件|鼠标|点击|点开|键盘|快捷键|剪贴板|记事本|计算器|画图|微信|QQ|钉钉|飞书|企业微信|腾讯会议|Steam|网易云|Word|Excel|PowerPoint|WPS|Photoshop|剪映|百度网盘|浏览器|B站|bilibili|哔哩|打开.{0,10}(软件|应用|程序|网站|网页|视频|剧|电影)|打开.{1,12}(然后|并|再|，)|给.{1,12}(发|发送).{0,8}(消息|信息|文字)|发(个|一条|一下|句).{0,8}(消息|信息)|搜索.{0,10}(剧|视频|电影)|播放|全屏|跳过广告|电脑操控|操作电脑|screenshot|screen\b|desktop|computer\s*use|window|click|cursor)/i

/** 用户近期消息是否带桌面操控意图：命中则直接下发 cu_desktop schema，省掉 ws_tool_search 整轮往返 */
export function wantsComputerUse(text: string): boolean {
  return CU_INTENT_RE.test(String(text || ''))
}

// —— 免模型即时指令（freefall instant command grammar 的安全子集）——
// 会话已在桌面操控上下文里 + 整条消息精确命中小词表 → 跳过 LLM 直接执行（chat 层仍走桌面确认闸门）。
// 词表只收「方向/结果明确、无歧义」的机械指令；任何像自然语言提问的消息都不命中，照常进模型循环。
export interface CuInstantCommand { action: string; args: Cfg; reply: string }

const CU_INSTANT_CMDS: Array<{ re: RegExp; make: () => CuInstantCommand }> = [
  { re: /^(截个?图|截屏|看看?屏(幕|子)?|看看?桌面|拍个?屏|看一眼屏幕)[吧啊呀嘛呢!！。.~～\s]*$/, make: () => ({ action: 'screenshot', args: {}, reply: '已截图，画面见右侧预览面板。' }) },
  { re: /^(往下滚(动)?|向下滚(动)?|滚下来|往下翻|向下翻|往下划|向下滑)[吧啊呀嘛呢!！。.~～\s]*$/, make: () => ({ action: 'scroll', args: { delta: -3 }, reply: '已向下滚动 3 格。' }) },
  { re: /^(往上滚(动)?|向上滚(动)?|滚上去|往上翻|向上翻|往上划|向上滑)[吧啊呀嘛呢!！。.~～\s]*$/, make: () => ({ action: 'scroll', args: { delta: 3 }, reply: '已向上滚动 3 格。' }) },
  { re: /^(按?一下?回车|回车|按?确定键?|按?[Ee]nter)[吧啊呀嘛呢!！。.~～\s]*$/, make: () => ({ action: 'key', args: { keys: '{ENTER}' }, reply: '已按回车。' }) },
  { re: /^(按?一下?[Ee][Ss][Cc]|按?退出键|按?esc键?)[吧啊呀嘛呢!！。.~～\s]*$/, make: () => ({ action: 'key', args: { keys: '{ESC}' }, reply: '已按 Esc。' }) },
]

/** 解析免模型即时指令；未命中返回 null。调用方须自行确认会话处于 CU 上下文（见 chat.ts 挂钩处） */
export function tryCuInstantCommand(text: string): CuInstantCommand | null {
  const t = String(text || '').trim()
  if (!t || t.length > 24) return null
  for (const cmd of CU_INSTANT_CMDS) {
    if (cmd.re.test(t)) return cmd.make()
  }
  return null
}

export function isComputerUseDangerous(args: Cfg, dataDir = ''): boolean {
  const action = String(args?.action || '').toLowerCase()
  if (action === 'clipboard') return String(args?.text ?? '') !== '' || (Array.isArray(args?.files) && args.files.length > 0)
  if (action === 'clipboard_image') return String(args?.op || 'save').toLowerCase() === 'set'
  if (action === 'batch') {
    const steps = Array.isArray(args?.steps) ? args.steps : []
    return steps.some((s: Cfg) => isComputerUseDangerous(s, dataDir))
  }
  if (action === 'macro_run') {
    if (!dataDir) return true
    const m = getMacro(dataDir, String(args.name || ''))
    if (!m) return false
    return m.steps.some((s) => isComputerUseDangerous(s, dataDir))
  }
  return CU_WRITE_ACTIONS.has(action)
}

let cuScriptPath = ''
function computerUseScript(): string {
  const content = '﻿' + COMPUTER_USE_PS1.replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n')
  // ps1 有更新时必须重写临时脚本：仅按路径存在性复用会让 daemon 一直跑旧版脚本（改 ps1 不生效的坑）
  if (cuScriptPath && existsSync(cuScriptPath)) {
    try { if (readFileSync(cuScriptPath, 'utf8') === content) return cuScriptPath } catch { /* 读失败则重写 */ }
  }
  const dir = join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'aivoice-cu')
  mkdirSync(dir, { recursive: true })
  cuScriptPath = join(dir, 'computer-use.ps1')
  writeFileSync(cuScriptPath, content, 'utf8')
  return cuScriptPath
}

type CuLiveListener = (ev: Cfg) => void
const cuLiveListeners = new Set<CuLiveListener>()
let cuLiveCapture = false
let lastCuFrame: { image: string; point: Cfg | null; action: string; summary: string; ts: number } | null = null
let cuAbortedUntil = 0
let cuAbortHook: ((reason: string) => void) | null = null

export function onComputerUseLive(fn: CuLiveListener): () => void {
  cuLiveListeners.add(fn)
  return () => { cuLiveListeners.delete(fn) }
}

function emitCuLive(ev: Cfg): void {
  for (const fn of cuLiveListeners) {
    try { fn(ev) } catch { /* 面板监听异常不影响桌面执行 */ }
  }
}

export function getComputerUseLastFrame(): Cfg | null {
  return lastCuFrame
}

let cuInFlight = 0
let cuActiveConv = '' // 桌面是单一物理资源：同一时间只允许一个会话的 CU 任务在跑（跨会话互斥）

/** 面板打开/手动刷新时抓一帧当前桌面：只更新面板画面，不进模型上下文 */
export async function captureComputerUsePreview(): Promise<Cfg | null> {
  if (process.platform !== 'win32') return null
  try {
    const shot = await cuDaemonCall({ action: 'screen', path: join(process.env.TEMP || '', 'aivoice-cu', 'live_preview.png') })
    if (shot?.ok && shot.path && existsSync(shot.path)) {
      const image = encodeDataUrl(readFileSync(shot.path), 'image/png')
      const point = { kind: 'cursor', x: shot.cursor_x ?? 0, y: shot.cursor_y ?? 0 }
      lastCuFrame = { image, point, action: 'screenshot', summary: '当前桌面画面', ts: Date.now() }
      emitCuLive({ phase: 'frame', image, point, ts: Date.now() })
      return lastCuFrame
    }
  } catch { /* 抓帧失败不影响面板打开 */ }
  return null
}

let cuPreviewTimer: NodeJS.Timeout | null = null
let cuPreviewBusy = false
// 人工闸门静默期：>0 时暂停 600ms 实时预览推帧（面板画面停留在进入前最后一帧，「发一次就静止」），
// 内部守候检测（wait_event/gate_state/文字探针）照常运行，闸门解除自动恢复刷新
let cuGateQuiet = 0
// 观察帧采集期间临时压住面板 600ms 预览泵：避免预览抓帧先一步排进单线程 daemon 队列，把模型观察 watch 顶到 0.6~1s
let cuPreviewHoldUntil = 0
export function holdCuPreview(untilTs: number): void { cuPreviewHoldUntil = Math.max(cuPreviewHoldUntil, untilTs) }
function cuGateQuietEnter(): void { cuGateQuiet++ }
function cuGateQuietExit(): void { cuGateQuiet = Math.max(0, cuGateQuiet - 1) }
/** 模型自主申请的静默作用域（wait_for/until 传 quiet=true）：进入时面板停帧，作用域结束自动恢复 */
export function cuGateQuietScope(on: boolean): (() => void) | null {
  if (!on) return null
  cuGateQuietEnter()
  return cuGateQuietExit
}

// 纯模型模式（对齐 freefall/Skydive 的无模板架构）：关闭本地确定性闸门模板——
// 词表闸门快路径、提示词闸门通知、「是否等待/交还人类」全由模型看帧自主决策；
// 安全护栏（确认卡/接管检测/写操作防重/急停）保持不变（freefall 安全门同理保留）
let cuFreeMode = false
export function setCuFreeMode(on: boolean): void { cuFreeMode = !!on }
export function isCuFreeMode(): boolean { return cuFreeMode }

/** 实时预览流：面板打开或 CU 执行期间每 600ms 推一张 960px JPEG（只走面板 SSE，绝不进模型上下文） */
function startCuPreviewLoop(): void {
  if (cuPreviewTimer || process.platform !== 'win32') return
  cuPreviewTimer = setInterval(async () => {
    if (cuGateQuiet > 0 || Date.now() < cuPreviewHoldUntil) return // 闸门静默或观察帧优先窗口：不插队预览帧，内部检测不受影响
    if (!cuLiveCapture && cuInFlight === 0) {
      if (cuPreviewTimer) clearInterval(cuPreviewTimer)
      cuPreviewTimer = null
      return
    }
    if (cuPreviewBusy || cuWaiters.size > 0 || !cuChild || cuChild.killed) return
    cuPreviewBusy = true
    try {
      const shot = await cuDaemonCall({ action: 'preview' })
      if (shot?.ok && (shot.b64 || (shot.path && existsSync(shot.path)))) {
        const image = shot.b64 ? 'data:image/jpeg;base64,' + String(shot.b64) : encodeDataUrl(readFileSync(shot.path), 'image/jpeg')
        const point = { kind: 'cursor', x: shot.cursor_x ?? 0, y: shot.cursor_y ?? 0 }
        lastCuFrame = { image, point, action: 'preview', summary: '实时画面', ts: Date.now() }
        emitCuLive({
          phase: 'frame', image, point,
          meta: { w: Number(shot.width) || 2560, h: Number(shot.height) || 1600, ox: Number(shot.origin_x) || 0, oy: Number(shot.origin_y) || 0 },
          ts: Date.now(),
        })
      }
    } catch { /* 抓帧失败不影响操控 */ } finally {
      cuPreviewBusy = false
    }
  }, 600)
  cuPreviewTimer.unref?.()
}

/** 面板打开时开启：写操作完成后自动补一张预览图推给面板（只走 SSE，不塞模型上下文） */
export function setComputerUseLiveCapture(on: boolean): void {
  cuLiveCapture = !!on
  if (cuLiveCapture) startCuPreviewLoop()
}

/**
 * Skydive 实时视频通道取帧：前台窗口区域截图（帧坐标 + 原点偏移 = 屏幕绝对坐标），
 * 返回可直接 input_image_buffer.append 的 JPEG base64（≤256KB 上游限制）。
 * scale = 物理像素 / 帧像素，调用方负责把模型给的帧内坐标换算回物理坐标。
 */
export async function captureCuRealtimeFrame(
  modelw = 960, modelq = 55,
  extra?: { hwnd?: number; scope?: string; match?: string },
): Promise<{ b64: string; width: number; height: number; modelWidth: number; modelHeight: number; scale: number; ox: number; oy: number; hwnd: number } | null> {
  if (process.platform !== 'win32') return null
  const MAX_RAW = 186 * 1024
  const attempts: Array<[number, number]> = [[modelw, modelq], [820, 46], [700, 40]]
  for (const [mw, mq] of attempts) {
    try {
      const payload: Cfg = { action: 'screen', modelw: mw, modelq: mq, model_only: true }
      if (extra?.hwnd) payload.hwnd = extra.hwnd
      else if (extra?.match) payload.match = extra.match
      else if (extra?.scope) payload.scope = extra.scope
      const j = await cuDaemonCall(payload)
      if (!j || j.ok === false) continue
      let b64 = ''
      if (j.model_b64) {
        b64 = String(j.model_b64)
        if (Math.floor(b64.length * 3 / 4) > MAX_RAW) continue
      } else {
        const p = String(j.model_path || '')
        if (!p || !existsSync(p)) continue
        const raw = readFileSync(p)
        if (!raw.length || raw.length > MAX_RAW) continue
        b64 = raw.toString('base64')
      }
      const mwOut = Number(j.model_width) || 0
      const mhOut = Number(j.model_height) || 0
      const w = Number(j.width) || 0
      const h = Number(j.height) || 0
      if (!mwOut || !w) continue
      return {
        b64, width: w, height: h || mhOut, modelWidth: mwOut, modelHeight: mhOut,
        scale: w / mwOut, ox: Number(j.origin_x) || 0, oy: Number(j.origin_y) || 0,
        hwnd: Number(j.hwnd || extra?.hwnd || 0) || 0,
      }
    } catch { /* 尝试下一档 */ }
  }
  return null
}

/** 实时通道开跑前预热：提前拉起 daemon 并把人工接管钩子 arm 掉（arm 枚举宿主进程族有开销，放在等模型首答期间做） */
export function prewarmComputerUseTask(convId: string): void {
  if (process.platform !== 'win32') return
  prewarmComputerUse()
  void beginComputerUseTurn(convId).catch(() => { /* 预热失败不影响主流程 */ })
}

/** 每个新用户指令开始时调用一次：清零宿主聊天框打字残留的接管信号并确保钩子 arm（任务中途各原子步骤绝不调用） */
export async function beginComputerUseTurn(convId: string): Promise<void> {
  if (process.platform !== 'win32') return
  const hadPause = lastTakeoverAt > 0 || !!getCuPerception().status().takeover
  lastTakeoverAt = 0
  await getCuPerception().beginTurn(convId)
  if (hadPause) emitCuLive({ phase: 'resumed', conv_id: convId, action: 'resume', detail: '已收到新指令，恢复桌面操控', ts: Date.now() })
}

export function onComputerUseAbort(fn: (reason: string) => void): void {
  cuAbortHook = fn
}

export function resetComputerUseAbort(): void {
  cuAbortedUntil = 0
}

/** 人工闸门解除后恢复执行：清除接管冷却与键鼠钩子残留（用户登录/输密码期间的物理操作不应阻塞后续任务） */
export async function resumeAfterHumanGate(): Promise<void> {
  lastTakeoverAt = 0
  getCuPerception().acknowledge()
  if (cuChild && !cuChild.killed) {
    try { await cuDaemonCall({ action: 'watch_control', op: 'reset' }) } catch { /* ignore */ }
  }
}

const CU_ACTION_LABEL: Record<string, string> = {
  screenshot: '截图', click: '点击', move: '移动鼠标', type: '输入文字', key: '按键',
  clipboard: '剪贴板', windows: '列窗口', activate: '激活窗口', tree: '读控件树',
  ping: '探测', displays: '显示器', scroll: '滚动', drag: '拖拽', window: '窗口管理',
  launch: '启动应用', uia: '控件操作', batch: '批量操作', watch: '画面感知', watch_control: '接管监听',
  preview: '实时预览', wechat_send: '微信发消息', apps: '本机应用清单', focus_app: '聚焦应用',
}

function describeCuAction(action: string, args: Cfg): string {
  if (action === 'click') return args.target ? `点击控件 ${args.target}` : `点击 (${args.x ?? 0}, ${args.y ?? 0})`
  if (action === 'type') return `输入「${String(args.text || '').slice(0, 40)}」`
  if (action === 'key') return `按键 ${[args.ctrl ? 'Ctrl' : '', args.alt ? 'Alt' : '', args.shift ? 'Shift' : '', args.win ? 'Win' : '', args.keys || ''].filter(Boolean).join('+')}`
  if (action === 'scroll') return `滚动 ${args.delta ?? -3} 格 @(${args.x ?? 0}, ${args.y ?? 0})`
  if (action === 'drag') return `拖拽 (${args.x ?? 0}, ${args.y ?? 0}) → (${args.to_x ?? 0}, ${args.to_y ?? 0})`
  if (action === 'activate' || action === 'window') return `${args.op || '激活'}「${args.match || ''}」`
  if (action === 'launch') return `启动 ${args.path || args.target || ''}`
  if (action === 'wechat_send') return `微信发消息给「${args.match || ''}」：${String(args.text || '').slice(0, 30)}`
  if (action === 'uia') return `${args.op || 'invoke'} 控件 ${args.target || ''}`
  if (action === 'batch') return `批量执行 ${Array.isArray(args.steps) ? args.steps.length : 0} 步`
  return CU_ACTION_LABEL[action] || action
}

function cuPointOf(action: string, args: Cfg, j: Cfg): Cfg | null {
  if (action === 'click') return { kind: 'click', x: j.x ?? args.x ?? 0, y: j.y ?? args.y ?? 0, button: j.button ?? 0 }
  if (action === 'move') return { kind: 'move', x: j.x ?? args.x ?? 0, y: j.y ?? args.y ?? 0 }
  if (action === 'scroll') return { kind: 'scroll', x: j.x ?? args.x ?? 0, y: j.y ?? args.y ?? 0, delta: j.delta ?? 0 }
  if (action === 'drag') return { kind: 'drag', x: j.from_x ?? args.x ?? 0, y: j.from_y ?? args.y ?? 0, to_x: j.to_x ?? args.to_x ?? 0, to_y: j.to_y ?? args.to_y ?? 0 }
  if (action === 'screenshot') return { kind: 'cursor', x: j.cursor_x ?? 0, y: j.cursor_y ?? 0 }
  return null
}

type CuChild = ReturnType<typeof spawn>
type Waiter = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

let cuChild: CuChild | null = null
let cuBuf = ''
let cuSeq = 0
let cuWaiters = new Map<string, Waiter>()
let cuIdleTimer: NodeJS.Timeout | null = null
let cuStartedAt = 0
let cuLastUsedAt = 0
let lastTreeHwnd = 0
let lastModelShotHwnd = 0
// until 同一条件未满足计数（会话级熔断用），命中成功即删；限长防内存膨胀
const untilUnmetCount = new Map<string, number>()
let cuPerception: CuPerceptionSource | null = null
let lastTakeoverAt = 0
let consecutiveNoChangeWrites = 0
const TAKEOVER_COOLDOWN_MS = 2500

// 微信外发防重：表情/图片或视觉复核延迟时，弱模型容易把「已提交但未复核」误判为失败并原样重发
let lastWechatSend: { key: string; ts: number } | null = null
const WECHAT_DEDUP_MS = 30_000

export function _wechatDedupForTest(convId: string, match: string, text: string, record = false): boolean {
  if (!convId) { lastWechatSend = null; return false }
  const key = `${convId}|${match.trim()}|${text.trim()}`
  if (record) { lastWechatSend = { key, ts: Date.now() }; return false }
  return !!lastWechatSend && lastWechatSend.key === key && Date.now() - lastWechatSend.ts < WECHAT_DEDUP_MS
}

function getCuPerception(): CuPerceptionSource {
  if (!cuPerception) {
    cuPerception = createCuPerceptionSource('local_daemon', { call: cuDaemonCall, isAlive: () => !!cuChild && !cuChild.killed })
  }
  return cuPerception
}
/* 增量截图：缓存上一张整屏的采样指纹。画面完全没变时（例如点击空白处后复核），
   不重复把大图塞进上下文，只回一句「画面未变」，省下视觉 token。光标/时间变化会导致
   指纹不同，此时照常传图——所以只在真正没动时才省，不会漏判。 */
let lastScreenFingerprint = ''
let lastFpData: Buffer | null = null

/* 帧时间线（移植 freefall 的 change-gated screen stream）：记录最近几次「画面实质变化」的帧。
   给模型附图时把当前帧之前的 1~2 张变化帧一并附上（带时间差说明），让模型看到加载/动画/
   跳转过程，减少「截图→思考→再截图」的往返。只在当前帧本身要附图时才附带，不额外制造附图。 */
const CU_TIMELINE_MAX = 8
const CU_TIMELINE_MAX_AGE_MS = 45_000
interface CuTimelineFrame { ts: number; url: string; path: string; fp: string }
let cuFrameTimeline: CuTimelineFrame[] = []

export function _cuTimelineResetForTest(): void {
  cuFrameTimeline = []
}

export function _cuTimelinePushForTest(path: string, url: string, fp: string): void {
  pushCuTimeline(path, url, fp)
}

function pushCuTimeline(path: string, url: string, fp: string): void {
  if (!path || !url) return
  const now = Date.now()
  const fpKey = String(fp || '')
  // 同指纹已在线（重复观察同一帧）：只刷新时间戳，不堆积条目
  const existing = fpKey ? cuFrameTimeline.find((f) => f.fp === fpKey) : undefined
  if (existing) { existing.ts = now; if (!existing.url && url) existing.url = url; return }
  cuFrameTimeline.push({ ts: now, url, path, fp: fpKey })
  while (cuFrameTimeline.length > CU_TIMELINE_MAX) cuFrameTimeline.shift()
}

/** 取当前帧之前最近的变化帧（排除与当前帧同指纹/同文件的），供附图时带上时间上下文 */
function timelineExtras(curFp: string, curPath: string, max: number): { images: Array<{ url: string; path: string }>; note: string } {
  // 纯模型模式只给当前最新一张画面：多显示器/多窗口下混入数秒前其它原点坐标的历史帧会让模型拿错图估坐标、也成倍增加视觉 prefill
  if (isCuFreeMode()) return { images: [], note: '' }
  const now = Date.now()
  const out: Array<{ url: string; path: string }> = []
  const ages: string[] = []
  for (let i = cuFrameTimeline.length - 1; i >= 0 && out.length < max; i--) {
    const f = cuFrameTimeline[i]!
    if (now - f.ts > CU_TIMELINE_MAX_AGE_MS) break
    if (curFp && f.fp && f.fp === curFp) continue
    if (f.path === curPath) continue
    if (!existsSync(f.path)) continue
    out.push({ url: f.url, path: f.path })
    ages.push(`${Math.max(0.1, Math.round((now - f.ts) / 100) / 10)}s 前`)
  }
  out.reverse(); ages.reverse()
  return { images: out, note: out.length ? `另附 ${out.length} 张此前变化画面（${ages.join('、')}），供判断加载/动画/跳转过程。` : '' }
}

export function _cuTimelineExtrasForTest(curFp: string, curPath: string, max: number): { images: Array<{ url: string; path: string }>; note: string } {
  return timelineExtras(curFp, curPath, max)
}

// 微信窗口锚点缓存：同一窗口（hwnd + 矩形）内搜索框/输入框位置稳定，首次视觉定位成功后记住，
// 后续发消息直接点锚点（省 2 次 VLM 定位 ~1s）；窗口移动/改尺寸 key 失效自动重新定位。
// 只在完整发送验证通过前被 verifySession 保护（点错/布局变了会被核验拦下并回落定位流程）。
type WechatAnchorKey = 'search' | 'input'
type WechatRect = { ox: number; oy: number; w: number; h: number }
type WechatAnchorEntry = { pts: Partial<Record<WechatAnchorKey, { rx: number; ry: number }>>; ts: number }
const wechatAnchors = new Map<string, WechatAnchorEntry>()
let wechatAnchorsLoadedDir = ''
function wechatAnchorKeyFor(label: string, rect: WechatRect): string {
  return `${label}:${Math.round(rect.w / 4) * 4}x${Math.round(rect.h / 4) * 4}`
}
function loadWechatAnchors(dataDir: string): void {
  if (!dataDir || wechatAnchorsLoadedDir === dataDir) return
  wechatAnchorsLoadedDir = dataDir
  try {
    const p = join(dataDir, 'cu_anchors.json')
    if (!existsSync(p)) return
    const j = JSON.parse(readFileSync(p, 'utf8'))
    if (!j?.anchors || typeof j.anchors !== 'object') return
    for (const [k, v] of Object.entries(j.anchors) as Array<[string, any]>) {
      if (v?.pts && typeof v.pts === 'object') wechatAnchors.set(k, { pts: v.pts, ts: Number(v.ts) || 0 })
    }
  } catch { /* 缓存损坏忽略 */ }
}
function saveWechatAnchors(dataDir: string): void {
  if (!dataDir) return
  try {
    writeFileSync(join(dataDir, 'cu_anchors.json'), JSON.stringify({ anchors: Object.fromEntries(wechatAnchors) }, null, 2), 'utf8')
  } catch { /* 写盘失败不影响发送 */ }
}
function wechatAnchorGet(key: string, name: WechatAnchorKey, rect: WechatRect | null): { x: number; y: number } | null {
  if (!key || !rect) return null
  const rel = wechatAnchors.get(key)?.pts?.[name]
  if (!rel) return null
  return { x: Math.round(rect.ox + rel.rx * rect.w), y: Math.round(rect.oy + rel.ry * rect.h) }
}
function wechatAnchorSet(key: string, name: WechatAnchorKey, pt: { x: number; y: number }, rect: WechatRect | null, dataDir: string): void {
  if (!key || !rect || rect.w <= 0 || rect.h <= 0) return
  const cur = wechatAnchors.get(key) || { pts: {}, ts: 0 }
  cur.pts[name] = { rx: (pt.x - rect.ox) / rect.w, ry: (pt.y - rect.oy) / rect.h }
  cur.ts = Date.now()
  wechatAnchors.delete(key)
  wechatAnchors.set(key, cur)
  while (wechatAnchors.size > 32) {
    const first = wechatAnchors.keys().next().value
    if (!first) break
    wechatAnchors.delete(first)
  }
  saveWechatAnchors(dataDir)
}
function wechatAnchorDrop(key: string, name: WechatAnchorKey, dataDir: string): void {
  const cur = wechatAnchors.get(key)
  if (cur) delete cur.pts[name]
  saveWechatAnchors(dataDir)
}

/** wechat_send 一次调用要发的消息列表：优先 messages 数组（按顺序），否则单条 text */
export function wechatMessageList(args: Cfg): string[] {
  const out: string[] = []
  if (Array.isArray(args?.messages)) {
    for (const x of args.messages) { const s = String(x ?? '').trim(); if (s) out.push(s) }
  }
  if (!out.length) {
    const t = String(args?.text ?? '').trim()
    if (t) out.push(t)
  }
  return out
}

// 最近一次成功发送的聊天会话（同窗口+同联系人，30s 内有效；微信/QQ 等通用视觉发送链路共用）：
// 紧接着再给同一个人发消息时，核验仍在会话里就直接输入发送，跳过「找聊天列表→搜索→点结果」整套流程。
let lastChatSent: { key: string; match: string; ts: number } | null = null

/** cu_decide 用量记账统一出口：必须记实际判定模型/运营商（通常是 cu_aux_model），否则模型选择统计失真 */
function logCuDecideUsage(
  logUsage: ((entry: Cfg) => void) | undefined,
  convId: string,
  ans: { usage?: { prompt: number; completion: number; cached: number }; model?: string; provider?: string },
  fallbackModel = '',
): void {
  if (!ans?.usage || typeof logUsage !== 'function') return
  try {
    logUsage({
      ts: Date.now() / 1000, provider: String(ans.provider || ''), model: String(ans.model || fallbackModel || ''),
      prompt: ans.usage.prompt, completion: ans.usage.completion, cached: ans.usage.cached,
      cost: null, rounds: 0, conv_id: convId, kind: 'cu_decide',
    })
  } catch { /* 记账失败不影响主流程 */ }
}

export function _wechatAnchorsResetForTest(): void {
  wechatAnchors.clear()
  wechatAnchorsLoadedDir = ''
  lastChatSent = null
}

/** 缩略图字节差异比例：0 = 完全相同，1 = 全不同。对光标/时钟等小面积变化鲁棒。 */
function textHash(s: string): string {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(36)
}

function fpDiffRatio(a: Buffer, b: Buffer): number {
  if (a.length !== b.length || !a.length) return 1
  let diff = 0
  // 缩略图已把每通道压到 4bit，这里允许 1 级色阶抖动（±1）不算变化
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!, bv = b[i]!
    const x = av >> 4, y = (av & 15)
    const p = bv >> 4, q = (bv & 15)
    if (Math.abs(x - p) > 1 || Math.abs(y - q) > 1) diff++
  }
  return diff / a.length
}

const CU_IDLE_MS = 10 * 60_000
const CU_REQ_TIMEOUT_MS = 20_000

function daemonTimeoutFor(req: Cfg): number {
  const a = String(req?.action || '')
  if (a === 'wechat_send') return 60_000
  if (a === 'focus_app' || a === 'launch') return 30_000
  if (a === 'batch') return Math.min(120_000, Math.max(45_000, (Array.isArray(req.steps) ? req.steps.length : 1) * 4_000))
  if (a === 'watch' || a === 'wait_change' || a === 'wait_event') return Math.max(12_000, Number(req.timeout_ms || 0) + 10_000)
  return CU_REQ_TIMEOUT_MS
}

/** 服务端关闭时主动回收 CU 常驻 PowerShell，避免守护进程 stdio 句柄让 Node 进程无法正常退出 */
export function shutdownComputerUseDaemon(): void {
  try { cuKillDaemon('server 关闭，回收 CU 守护进程') } catch { /* ignore */ }
}

function cuKillDaemon(reason = 'daemon 已关闭') {
  if (cuPreviewTimer) { clearInterval(cuPreviewTimer); cuPreviewTimer = null }
  for (const w of cuWaiters.values()) { clearTimeout(w.timer); w.reject(new Error(reason)) }
  cuWaiters = new Map()
  if (cuIdleTimer) { clearTimeout(cuIdleTimer); cuIdleTimer = null }
  if (cuChild && !cuChild.killed) { try { cuChild.kill() } catch { /* ignore */ } }
  cuChild = null
  cuBuf = ''
}

function cuDaemon(): CuChild {
  if (cuChild && !cuChild.killed && cuChild.exitCode === null) return cuChild
  cuBuf = ''
  cuWaiters = new Map()
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', computerUseScript(), '-Daemon',
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  cuStartedAt = Date.now()
  child.stdout!.on('data', (d: Buffer) => {
    cuBuf += d.toString('utf8')
    let i: number
    while ((i = cuBuf.indexOf('\n')) >= 0) {
      const line = cuBuf.slice(0, i).trim(); cuBuf = cuBuf.slice(i + 1)
      if (!line) continue
      let parsed: any = null
      try { parsed = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { /* 忽略非 JSON 行 */ }
      if (!parsed) continue
      if (parsed.event === 'hotkey_abort') {
        abortComputerUse('hotkey')
        continue
      }
      const id = parsed.req_id ? String(parsed.req_id) : [...cuWaiters.keys()][0]
      const w = id ? cuWaiters.get(id) : undefined
      if (!w || !id) continue
      cuWaiters.delete(id)
      clearTimeout(w.timer)
      w.resolve(parsed)
    }
  })
  child.stderr!.on('data', () => { /* 噪声忽略，错误走超时/回退 */ })
  child.on('exit', () => { if (cuChild === child) cuKillDaemon('daemon 进程退出') })
  cuChild = child
  return child
}

export function callCuDaemonRaw(req: Cfg, opts?: { noSpawn?: boolean; timeoutMs?: number }): Promise<any> {
  return cuDaemonCall(req, opts)
}

export function isCuDaemonRunning(): boolean {
  return !!(cuChild && cuChild.exitCode === null && !cuChild.killed && cuChild.stdin?.writable)
}

function cuDaemonCall(req: Cfg, opts?: { noSpawn?: boolean; timeoutMs?: number }): Promise<any> {
  if (opts?.noSpawn && !isCuDaemonRunning()) return Promise.resolve({ ok: false, error: 'daemon_not_running' })
  const child = cuDaemon()
  if (cuIdleTimer) clearTimeout(cuIdleTimer)
  cuLastUsedAt = Date.now()
  cuIdleTimer = setTimeout(() => cuKillDaemon(), CU_IDLE_MS)
  cuIdleTimer.unref?.()
  const id = `r${++cuSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cuWaiters.delete(id)
      // 超时说明 PowerShell 卡住或还在跑旧指令，直接杀掉重启，避免迟到响应污染后续请求
      cuKillDaemon('daemon 请求超时，已自动重启')
      reject(new Error(`daemon 请求超时（${String(req.action || '')}）`))
    }, opts?.timeoutMs ?? daemonTimeoutFor(req))
    cuWaiters.set(id, { resolve, reject, timer })
    try {
      if (!child.stdin!.writable) throw new Error('daemon stdin 不可写')
      child.stdin!.write(JSON.stringify({ ...req, id }) + '\n')
    } catch (e: any) {
      clearTimeout(timer)
      cuWaiters.delete(id)
      reject(e)
    }
  })
}

/** 本地只读界面文字取证（纯 UIA 控件表，零 LLM）；指定 hwnd 时若窗口已销毁则标记 windowGone（登录成功瞬间 <10ms 感知） */
async function probeLocalUiText(opts: { match?: string; hwnd?: number; skipUia?: boolean } = {}): Promise<{
  hwnd: number; window: string; uiaText: string; uiaCount: number; windowGone: boolean
}> {
  let windowGone = false
  const tr = opts.skipUia ? null : await cuDaemonCall({ action: 'tree', ...(opts.hwnd ? { hwnd: opts.hwnd } : opts.match ? { match: opts.match } : {}) }).catch(() => null)
  if (opts.hwnd && (!tr || tr.ok === false)) windowGone = true
  const hwnd = Number(tr?.hwnd || opts.hwnd || 0)
  if (tr?.hwnd) lastTreeHwnd = hwnd
  const uiaItems = Array.isArray(tr?.items) ? tr.items : []
  const uiaText = `${String(tr?.all_text || '')}\n${uiaItems.map((it: any) => `${it.id || ''} ${String(it.name || '')}`).join('\n')}`.trim()
  return { hwnd, window: String(tr?.window || ''), uiaText, uiaCount: uiaItems.length, windowGone }
}

function pushArg(psArgs: string[], k: string, v: any) {
  if (v !== undefined && v !== null && v !== '') psArgs.push('-' + k, String(v))
}

function buildSingleArgs(action: string, args: Cfg): string[] {
  const psArgs: string[] = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', computerUseScript(), '-Action', action]
  pushArg(psArgs, 'X', args.x); pushArg(psArgs, 'Y', args.y)
  pushArg(psArgs, 'W', args.w); pushArg(psArgs, 'H', args.h)
  pushArg(psArgs, 'ToX', args.to_x); pushArg(psArgs, 'ToY', args.to_y)
  pushArg(psArgs, 'Delta', args.delta); pushArg(psArgs, 'Monitor', args.monitor)
  pushArg(psArgs, 'Text', args.text); pushArg(psArgs, 'Keys', args.keys)
  pushArg(psArgs, 'Match', args.match); pushArg(psArgs, 'Path', args.path)
  pushArg(psArgs, 'Button', args.button); pushArg(psArgs, 'Clicks', args.clicks)
  pushArg(psArgs, 'Delay', args.delay); pushArg(psArgs, 'Scope', args.scope)
  pushArg(psArgs, 'Role', args.role); pushArg(psArgs, 'Target', args.target)
  pushArg(psArgs, 'Op', args.op); pushArg(psArgs, 'Method', args.method)
  pushArg(psArgs, 'Hwnd', args.hwnd)
  pushArg(psArgs, 'Image', args.image)
  pushArg(psArgs, 'Side', args.side); pushArg(psArgs, 'Left', args.left); pushArg(psArgs, 'Right', args.right)
  pushArg(psArgs, 'TimeoutMs', args.timeout_ms); pushArg(psArgs, 'Tolerance', args.tolerance)
  pushArg(psArgs, 'DurationMs', args.duration_ms)
  if (args.allow_dangerous === true) psArgs.push('-AllowDangerous')
  if (args.observe === true) psArgs.push('-Observe')
  if (args.relative === true) psArgs.push('-Relative')
  if (args.new_instance === true) psArgs.push('-NewInstance')
  if (args.steps) pushArg(psArgs, 'Steps', JSON.stringify(args.steps))
  if (args.ctrl === true) psArgs.push('-Ctrl')
  if (args.alt === true) psArgs.push('-Alt')
  if (args.shift === true) psArgs.push('-Shift')
  if (args.win === true) psArgs.push('-Win')
  if (args.annotate === true) psArgs.push('-Annotate')
  return psArgs
}

async function cuSingleCallAsync(psAction: string, args: Cfg): Promise<{ j: any; stderr: string; status: number | null; err?: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('powershell.exe', buildSingleArgs(psAction, args), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e: any) {
      return resolve({ j: {}, stderr: '', status: null, err: e?.message || String(e) })
    }
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 25_000)
    child.stdout?.on('data', (d: Buffer) => { if (outChunks.reduce((s, b) => s + b.length, 0) < 16 * 1024 * 1024) outChunks.push(d) })
    child.stderr?.on('data', (d: Buffer) => errChunks.push(d))
    child.on('error', (e) => { clearTimeout(timer); resolve({ j: {}, stderr: '', status: null, err: e.message }) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      const stdout = decodeBufferAuto(Buffer.concat(outChunks)).trim()
      const stderr = decodeBufferAuto(Buffer.concat(errChunks)).trim()
  let j: any = {}
  try { j = JSON.parse(stdout.replace(/^\uFEFF/, '')) } catch { /* 统一报错 */ }
      resolve({ j, stderr, status: code })
    })
  })
}

function buildDaemonPayload(psAction: string, args: Cfg): Cfg {
  const payload: Cfg = { action: psAction }
  const keys = [
    'x', 'y', 'w', 'h', 'to_x', 'to_y', 'delta', 'monitor', 'text', 'keys', 'path',
    'match', 'scope', 'role', 'target', 'op', 'method', 'button', 'clicks', 'delay',
    'ctrl', 'alt', 'shift', 'win', 'annotate', 'hwnd',
    'image', 'side', 'left', 'right', 'timeout_ms', 'tolerance', 'allow_dangerous', 'duration_ms',
    'observe', 'relative', 'new_instance', 'preview_only', 'since_ts',
    'observe_budget_ms', 'observe_stable_ms', 'observe_quiet_ms', 'modelw', 'modelq', 'model_only', 'hold_ms',
    'table_id', 'stable_ms', 'quiet_ms', 'always_frame', 'skip_tree', 'clear', 'enter', 'paste_wait_ms', 'uia_timeout_ms', 'observe_min_change', 'hdelta', 'print_window',
  ]
  for (const k of keys) {
    if (args[k] !== undefined && args[k] !== null) payload[k] = args[k]
  }
  if (Array.isArray(args.steps)) payload.steps = args.steps
  if (Array.isArray(args.messages)) payload.messages = args.messages
  if (Array.isArray(args.files)) payload.files = args.files
  return payload
}

export function prewarmComputerUse(): void {
  if (process.platform !== 'win32' || cuChild) return
  void cuDaemonCall({ action: 'ping' }).catch(() => { /* 预热失败下次调用再走单次降级 */ })
}

export function abortComputerUse(reason = 'manual'): Cfg {
  const wasRunning = !!cuChild
  cuAbortedUntil = Date.now() + 60_000
  cuActiveConv = ''
  cuKillDaemon('已被用户急停')
  lastScreenFingerprint = ''; lastFpData = null // 急停后画面可能已变，下次截图必须重新传图
  cuFrameTimeline = [] // 急停后时间线同样作废，避免把急停前的画面当作「变化过程」附上
  try { cuAbortHook?.(reason) } catch { /* ignore */ }
  emitCuLive({ phase: 'aborted', reason, ts: Date.now() })
  return { ok: true, aborted: wasRunning || reason !== 'manual' }
}

export function computerUseStatus(): Cfg {
  return {
    ok: true,
    supported: process.platform === 'win32',
    daemon_running: !!cuChild && !cuChild.killed && cuChild.exitCode === null,
    pid: cuChild?.pid ?? null,
    uptime_ms: cuStartedAt ? Date.now() - cuStartedAt : 0,
    last_used_ms: cuLastUsedAt ? Date.now() - cuLastUsedAt : null,
    pending: cuWaiters.size,
    active: cuInFlight > 0,
    live_capture: cuLiveCapture,
    aborted_until: cuAbortedUntil > Date.now() ? cuAbortedUntil : 0,
    takeover: getCuPerception().status(),
    hotkey: 'Ctrl+Alt+Esc',
  }
}

/** 测试专用：强制重置 daemon 状态 */
export function _resetComputerUseForTest(): void {
  cuKillDaemon()
  lastTreeHwnd = 0
  cuActiveConv = ''
  lastScreenFingerprint = ''; lastFpData = null
  cuFrameTimeline = []
  lastWechatSend = null
  lastTakeoverAt = 0
  cuAbortedUntil = 0
}

function runMacroCommand(action: string, args: Cfg, dataDir: string): Cfg {
  if (!dataDir) return { ok: false, summary: '宏不可用', for_model: '缺少数据目录，无法读写操作宏。' }
  try {
    if (action === 'macro_save') {
      const steps = Array.isArray(args.steps) && args.steps.length ? args.steps : getRecentFlow(dataDir, String(args.conv_id || ''))
      const m = saveMacro(dataDir, String(args.name || ''), steps, String(args.description || ''))
      return { ok: true, summary: `已保存宏「${m.name}」(${m.steps.length} 步)`, for_model: `操作宏「${m.name}」已保存（${m.steps.length} 步），以后用 action=macro_run, name="${m.name}" 一键零 token 回放。`, label: '桌面 › 保存宏' }
    }
    if (action === 'macro_list') {
      const list = listMacros(dataDir)
      const brief = list.map((m) => `- ${m.name}（${m.steps.length} 步）：${m.description || '无说明'}`).join('\n')
      return { ok: true, summary: `共 ${list.length} 个宏`, for_model: list.length ? `已保存的桌面操作宏：\n${brief}` : '还没有保存任何操作宏。可用 macro_record_start/stop 边操作边录制，或 macro_save 直接保存步骤。', label: '桌面 › 操作宏' }
    }
    if (action === 'macro_delete') {
      const gone = deleteMacro(dataDir, String(args.name || ''))
      return { ok: gone, summary: gone ? '宏已删除' : '宏不存在', for_model: gone ? `宏「${args.name}」已删除。` : `找不到宏「${args.name}」。`, label: '桌面 › 删除宏' }
    }
    if (action === 'macro_record_start') {
      startMacroRecord(dataDir, String(args.conv_id || ''), String(args.name || ''), String(args.description || ''))
      return { ok: true, summary: `开始录制宏「${args.name}」`, for_model: `已开始录制宏「${args.name}」。接下来你执行的每个桌面写动作都会被记入；完成后调 action=macro_record_stop 保存。`, label: '桌面 › 开始录制' }
    }
    if (action === 'macro_record_stop') {
      const r = stopMacroRecord(dataDir, String(args.conv_id || ''))
      return { ok: true, summary: `宏「${r.name}」已保存(${r.count} 步)`, for_model: `录制结束，已保存宏「${r.name}」（共 ${r.count} 步）。以后可用 action=macro_run, name="${r.name}", vars={...} 零 token 回放。`, label: '桌面 › 结束录制' }
    }
  } catch (e: any) {
    return { ok: false, summary: '宏操作失败', for_model: `宏操作失败：${e?.message || e}` }
  }
  return null as any
}

export async function runComputerUse(args: Cfg, opts: { convId?: string; dataDir?: string; cfgStore?: ConfigStore; logUsage?: (entry: Cfg) => void } = {}): Promise<Cfg> {
  const action = String(args.action || '').toLowerCase()
  const convId = String(opts.convId || '')
  const dataDir = String(opts.dataDir || '')
  if (cuAbortedUntil > Date.now() && isComputerUseDangerous(args, dataDir)) {
    return {
      ok: false, summary: '桌面操控已急停',
      for_model: '用户刚通过急停按钮或全局热键（Ctrl+Alt+Esc）终止了桌面操控。请立即停止操作电脑，不要重试，向用户说明已停止并等待新指令。',
    }
  }
  if (action.startsWith('macro_') && action !== 'macro_run') {
    return runMacroCommand(action, { ...args, conv_id: convId }, dataDir)
  }
  if (action === 'macro_run') {
    const m = dataDir ? getMacro(dataDir, String(args.name || '')) : null
    if (!m) return { ok: false, summary: '宏不存在', for_model: `找不到操作宏「${args.name || ''}」，可先调 action=macro_list 查看已有宏。` }
    const steps = renderMacroSteps(m.steps, (args.vars as Cfg) || {})
    args = { ...args, action: 'batch', steps }
  }
  const writeOp = isComputerUseDangerous(args, dataDir)
  if (writeOp && lastTakeoverAt && Date.now() - lastTakeoverAt < TAKEOVER_COOLDOWN_MS) {
    return {
      ok: false, interrupted: 'human_takeover', summary: '已暂停：人工接管冷却中',
      for_model: '刚刚检测到用户手动接管了电脑，系统已暂停 AI 键鼠输入以防争抢。请勿立即重试；请先用文字向用户确认是否继续操作，待用户明确回复后再执行。',
    }
  }
  // 跨会话互斥：另一个会话的 CU 任务正在执行（含其 until 守候期间）时，本会话不得抢占桌面。
  // 必须先于 perception 激活检查——激活会把接管监听器切到新会话，争抢时不能偷走对方的监听。
  if (cuInFlight > 0 && cuActiveConv && convId && cuActiveConv !== convId) {
    return {
      ok: false, summary: '另一个会话正在操控桌面',
      for_model: `检测到另一个会话正在执行桌面任务（鼠标键盘同一时刻只能归一方使用）。请勿争抢；等对方任务结束后再试，或请用户急停（Ctrl+Alt+Esc）后重新发起。`,
      mutex_blocked: true,
    }
  }
  // 只在钩子尚未 arm 时激活（幂等 arm，不做 reset）；绝不在每个原子步骤前清钩子/清接管冷却——
  // 否则会抹掉模型思考期间用户的真实接管动作。每轮用户指令的复位由 beginComputerUseTurn 统一做一次。
  if ((writeOp || action === 'watch' || action === 'until' || action === 'wait_for') && !getCuPerception().status().armed) {
    await getCuPerception().activate(convId)
  }
  if (cuInFlight === 0 || !cuActiveConv) cuActiveConv = convId || cuActiveConv
  const t0 = Date.now()
  cuInFlight++
  startCuPreviewLoop()
  if (!args.__internal) emitCuLive({ phase: 'start', conv_id: convId, action, detail: describeCuAction(action, args), ts: t0 })
  let res: Cfg
  try {
    res = await runComputerUseInner(args, convId, dataDir, opts.cfgStore, opts.logUsage)
  } finally {
    cuInFlight--
    if (cuInFlight === 0) cuActiveConv = ''
  }
  const ms = Date.now() - t0
  // 六时钟剖析：每个动作记一行（freefall 同款 JSONL），汇总看 GET /api/cu/latency
  recordLatency({
    kind: 'cu_action', action,
    ok: res?.ok !== false, interrupted: res?.interrupted === 'human_takeover' ? 1 : 0,
    ...(res?.interrupted === 'human_takeover' ? { takeover_kind: String(res?.takeover_kind || '') } : {}),
    // elapsed_ms 必须是本工具完整墙钟耗时（如 vision_click 含截图+VL 定位），内部子步骤耗时另记 inner_ms
    elapsed_ms: ms, inner_ms: Number(res?.elapsed_ms) || undefined,
  })
  try { journalAdd(convId, dataDir || (opts.cfgStore as any)?.dataDir, formatCuJournalLine(action, args, res)) } catch { /* 记账失败不影响主流程 */ }
  try { recordCuStepTrace(convId, args, res) } catch { /* 短期轨迹记录失败不影响主流程 */ }
  if (res.interrupted === 'human_takeover') {
    lastTakeoverAt = Date.now()
    getCuPerception().noteTakeover(String(res.takeover_kind || ''), convId)
    const takeoverImg = Array.isArray(res.images) && res.images.length ? String(res.images[0]) : undefined
    if (takeoverImg) lastCuFrame = { image: takeoverImg, point: null, action, summary: res.summary || '', ts: Date.now() }
    emitCuLive({
      phase: 'paused', conv_id: convId, action, ok: false, reason: 'human_takeover',
      summary: res.summary || '已暂停：用户接管了电脑', elapsed_ms: res.elapsed_ms ?? ms,
      image: takeoverImg, ts: Date.now(),
    })
    return res
  }
  if (res.ok !== false && dataDir && action !== 'screenshot' && writeOp) {
    recordMacroStep(dataDir, convId, args)
    recordRecentFlowStep(dataDir, convId, args, res)
  }
  // 纯模型模式：任何成功写操作后若未带回模型帧（例如画面变化小/无变化被跳过），补一张内存直出 JPEG 放进 model_images，
  // 保证模型每步都拿到最新画面直接决策，不再为它「看不见结果」多触发一轮 screenshot 工具调用。
  if (isCuFreeMode() && res.ok !== false && !res.interrupted && writeOp && args.observe !== false && !args.__skipPanelShot && !(Array.isArray(res.model_images) && res.model_images.length)) {
    try {
      const shot = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 68, model_only: true })
      const f = shot?.ok ? frameFromShot(shot) : null
      if (f) {
        const mImgs = [f]
        res.model_images = mImgs
        res.images = mImgs.map((x) => x.url)
        res.for_model = `${res.for_model || res.summary || ''}\n已补附当前最新画面，直接据此决定下一步，无需再调 screenshot。${f.coord || frameCoordNote(shot)}`
      }
    } catch { /* 补帧失败不阻塞 */ }
  }
  let image = cuLiveCapture && Array.isArray(res.images) && res.images.length ? String(res.images[0]) : ''
  let point = cuPointOf(action, args, (args as any).__cursor || {})
  // 截图分支能从 model_images 拿到坐标；写操作在面板打开时自动补一张预览帧
  if (res.ok !== false && !image && !args.__skipPanelShot && cuLiveCapture && process.platform === 'win32' && (action === 'screenshot' || writeOp)) {
    try {
      const shot = await cuDaemonCall({ action: 'screen', preview_only: true, model_only: true, modelw: 1280, modelq: 65 })
      if (shot?.ok && shot.model_b64) {
        image = 'data:image/jpeg;base64,' + String(shot.model_b64)
        point = { kind: 'cursor', x: shot.cursor_x ?? 0, y: shot.cursor_y ?? 0 }
      }
    } catch { /* 预览补帧失败不影响主结果 */ }
  }
  if (image) lastCuFrame = { image, point, action, summary: res.summary || '', ts: Date.now() }
  if (!args.__internal) emitCuLive({
    phase: 'done', conv_id: convId, action, ok: res.ok !== false,
    summary: res.summary || '', elapsed_ms: res.elapsed_ms ?? ms,
    point, image: cuLiveCapture ? image || undefined : undefined, ts: Date.now(),
  })
  return res
}

function readFrameImage(filePath: any): { url: string; path: string } | null {
  const p = String(filePath || '')
  if (!p || !existsSync(p)) return null
  const mime = /\.jpe?g$/i.test(p) ? 'image/jpeg' : 'image/png'
  try { return { url: encodeDataUrl(readFileSync(p), mime), path: p } } catch { return null }
}

type ModelFrameRef = { url: string; path: string; coord?: string }

/** 优先用 daemon 内存直出的 model_b64 构造 dataUrl（省 readFileSync），无 b64 时回退读 model_path/path */
function frameFromShot(shot: Cfg | null | undefined): ModelFrameRef | null {
  if (!shot) return null
  const base = shot.model_b64
    ? { url: 'data:image/jpeg;base64,' + String(shot.model_b64), path: String(shot.model_path || '') || 'memory://frame.jpg' }
    : readFrameImage(shot.model_path) || readFrameImage(shot.path)
  if (!base) return null
  return { ...base, coord: frameCoordNote(shot) }
}

/** 给定位小模型的高分辨率原图宽度：主模型仍收 1280 缩略图省 prefill，定位图保留小字与图标真实像素，放大裁剪不再是“假放大” */
const CU_LOCATOR_MAXW = 2560

/** 附图坐标说明：模型只需给「图内像素坐标 + relative=true」，缩放与窗口偏移由 daemon 换算。
 *  此前附图是缩小的（如双屏 4480px 压到 1280px）却不告诉模型缩放比，坐标直接当物理像素用，是点击偏差的根因之一。 */
function frameCoordNote(j: Cfg): string {
  const mw = Number(j.model_width) || Number(j.width) || 0
  const mh = Number(j.model_height) || Number(j.height) || 0
  const sw = Number(j.width) || mw
  const sh = Number(j.height) || mh
  const sx = Number(j.scale_x) || (mw ? sw / mw : 1)
  const sy = Number(j.scale_y) || (mh ? sh / mh : 1)
  const scaled = Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01
  const origin = `区域左上角对应屏幕坐标 ${j.origin_x ?? 0},${j.origin_y ?? 0}`
  const how = '估这张图里的位置时按这张图左上角为(0,0)的图内像素填 x/y 并传 relative=true（不要按物理分辨率或其它图的尺寸估，也不要自己乘倍数）。'
  return scaled
    ? `附图像素尺寸为 ${mw}×${mh}（原窗口/区域物理尺寸 ${sw}×${sh}，缩放 ${sx.toFixed(2)} 倍；左上角屏幕坐标 ${j.origin_x ?? 0},${j.origin_y ?? 0}）。${how}`
    : `附图像素尺寸为 ${mw}×${mh}（未缩小；左上角屏幕坐标 ${j.origin_x ?? 0},${j.origin_y ?? 0}）。${how}`
}

function attachObservedFrame(j: Cfg): { model_images: ModelFrameRef[]; images: string[]; note: string } {
  if (j.observe && j.observe.changed === false) {
    consecutiveNoChangeWrites++
  } else if (j.observe && j.observe.changed === true) {
    consecutiveNoChangeWrites = 0
  }
  const stallWarn = consecutiveNoChangeWrites >= 2
    ? `\n【系统纠偏 · 连续 ${consecutiveNoChangeWrites} 次操作画面无变化】这些动作未让画面产生可感知变化（若最新附图里目标其实已达成或内容已出现，请忽略本提示直接继续或收尾，不要重做！）；若确认未达成，禁止继续用同一坐标盲点，改用 click(target="按钮文字") 或 vision_click(query="元素外观与位置描述")。`
    : ''
  if (!j.observe_path && !j.observe_b64) {
    return { model_images: [], images: [], note: (j.observe && j.observe.changed === false ? '边做边看：画面无明显变化。' : '') + stallWarn }
  }
  const baseImg = j.observe_b64
    ? { url: 'data:image/jpeg;base64,' + String(j.observe_b64), path: String(j.observe_path || 'memory://observe.jpg') }
    : readFrameImage(j.observe_path)
  if (!baseImg) return { model_images: [], images: [], note: '' }
  try { if (j.observe_fpdata) lastFpData = Buffer.from(String(j.observe_fpdata), 'base64') } catch { /* ignore */ }
  pushCuTimeline(baseImg.path, baseImg.url, String(j.observe_fpdata || ''))
  const tl = timelineExtras(String(j.observe_fpdata || ''), baseImg.path, 1)
  const coord = frameCoordNote({
    width: j.observe_width, height: j.observe_height, model_width: j.observe_model_width, model_height: j.observe_model_height,
    origin_x: j.observe_origin_x, origin_y: j.observe_origin_y,
  })
  const img: ModelFrameRef = { ...baseImg, coord }
  const historyImgs = tl.images.map((f) => ({ ...f, coord: '历史变化帧（仅供看变化过程，勿按它估坐标；坐标一律以最后一张当前帧为准）。' }))
  const noChange = j.observe?.changed === false
  return {
    // 时间线帧按时间正序排在前，当前帧在最后；images[0] 保持当前帧（面板预览取它）
    model_images: historyImgs.length ? [...historyImgs, img] : [img],
    images: historyImgs.length ? [img.url, ...historyImgs.map((f) => f.url)] : [img.url],
    note: noChange
      ? `已附动作后的当前画面供核对（观察 ${j.observe?.waited_ms ?? 0}ms）。若画面确未变化，禁止在同一坐标盲目重试，请先看图确认原因或改用文字/视觉定位。${coord}${stallWarn}`
      : `已自动附上动作后的最新画面（画面已变化并稳定，观察 ${j.observe?.waited_ms ?? 0}ms），直接据此决定下一步，无需再调 screenshot。${coord}${tl.note}${stallWarn}`,
  }
}

/** 自绘界面兜底：UIA 控件 < 3 个时附窗口截图。直接用 model_only JPEG（不落整屏 PNG、不跑 UIA 标注，省 0.3~0.6s），
 *  目标定位交给 vision_click（两段式放大精定位）。 */
async function captureSomFrame(hwnd: number): Promise<{ note: string; lines: string; model_images: Array<{ url: string; path: string }>; images: string[] } | null> {
  const shot = await cuDaemonCall({ action: 'screen', hwnd, modelw: 1280, modelq: 72, model_only: true }).catch(() => null)
  if (!shot?.ok) return null
  const img = frameFromShot(shot)
  if (!img) return null
  syncCuElementTable(hwnd, String(shot.table_id || 'selfdrawn'), [])
  return {
    note: '检测到自绘界面（UIA 内部控件 < 3 个），已附当前窗口截图：请用 vision_click(query="元素描述") 让视觉模型精确定位并点击（两段式放大定位），禁止手估像素坐标。',
    lines: '',
    model_images: [img],
    images: [img.url],
  }
}

/** 取窗口物理矩形（用于锚点/续发缓存的 key；窗口移动或改尺寸后 key 变化自动失效） */
async function cuWindowRectOf(hwnd: number): Promise<{ x: number; y: number; w: number; h: number } | null> {
  if (!hwnd) return null
  try {
    const wl = await cuDaemonCall({ action: 'windows' })
    const hit = (Array.isArray(wl?.windows) ? wl.windows : []).find((w: any) => Number(w.hwnd) === hwnd)
    if (hit) return { x: Number(hit.x) || 0, y: Number(hit.y) || 0, w: Number(hit.w) || 0, h: Number(hit.h) || 0 }
  } catch { /* ignore */ }
  return null
}

interface VisualChatSendOpts {
  appName: string
  hwnd: number
  match: string
  messages: string[]
  rect?: { ox?: number; oy?: number; w?: number; h?: number }
  convId: string
  dataDir: string
  cfgStore: ConfigStore
  logUsage?: (entry: Cfg) => void
  t0?: number
}

/**
 * 通用聊天软件「视觉发送」状态机（Skydive 式：不依赖任何 App 专用 UIA 文本，纯看屏 + 快速判定核验）：
 * 找会话（同会话续发缓存 → 左侧列表直接点 → 搜索框锚点 → 视觉定位搜索框/联系人）→ 核对会话标题 →
 * 定位输入框 → 连续发送多条消息 → 视觉核验消息已出现。
 * 微信（wechat_send）与 UIA 不可用的 Chromium/Electron 聊天软件（QQ NT 等，send_message 检测到自绘界面后）共用同一套逻辑。
 */
async function executeVisualChatSend(opts: VisualChatSendOpts): Promise<Cfg> {
  const label = opts.appName || '聊天软件'
  const m = String(opts.match || '').trim()
  const msgList = (opts.messages || []).map((x) => String(x ?? '').trim()).filter(Boolean)
  const t0 = opts.t0 ?? Date.now()
  const { cfgStore, logUsage, convId } = opts
  const hwnd = Number(opts.hwnd) || 0
  if (!m || !msgList.length) {
    return { ok: false, summary: '缺少消息内容', for_model: `${label}发消息需要 match 与 text/messages（消息内容）。`, elapsed_ms: Date.now() - t0 }
  }
  const t = msgList[msgList.length - 1]!
  // 锚点缓存 key：同一窗口(hwnd)+同一矩形内，搜索框/输入框位置稳定
  let rect = opts.rect && Number(opts.rect.w) ? { ox: Number(opts.rect.ox) || 0, oy: Number(opts.rect.oy) || 0, w: Number(opts.rect.w) || 0, h: Number(opts.rect.h) || 0 } : null
  if (!rect && hwnd) {
    const r = await cuWindowRectOf(hwnd)
    if (r) rect = { ox: r.x, oy: r.y, w: r.w, h: r.h }
  }
  loadWechatAnchors(opts.dataDir)
  const anchorKey = rect ? wechatAnchorKeyFor(label, rect) : ''
  const runStep = (a: Cfg) => runComputerUse({ __skipPanelShot: true, ...a }, { convId, dataDir: opts.dataDir, cfgStore, logUsage })
  let lastVisionErr = ''
  // 窗口模型帧 JPEG（model_only，1280q72 内存直出）：不落盘、不跑 UIA 标注；保持 1280q72 保证列表行/标题小字清晰可读。
  // 抓帧前后压住 600ms 面板预览（否则 VL 网络定位 ~0.7s 期间 cuWaiters 为空，预览会插进 daemon 让随后的物理点击多等 300~400ms），
  // 并把这张帧直接推给面板当预览——一套画面同时喂模型和 UI，不额外多抓一帧。
  const visionShot = async (): Promise<{ img: { url: string; path: string }; w: number; h: number; sx: number; sy: number; ox: number; oy: number } | null> => {
    holdCuPreview(Date.now() + 1500)
    const shot = await cuDaemonCall({ action: 'screen', ...(hwnd ? { hwnd } : {}), modelw: 1280, modelq: 72, model_only: true }).catch(() => null)
    if (!shot?.ok) return null
    const img = frameFromShot(shot)
    if (!img) return null
    holdCuPreview(Date.now() + 1200)
    const mw = Number(shot.model_width) || 0, mh = Number(shot.model_height) || 0
    const pw = Number(shot.width) || mw, ph = Number(shot.height) || mh
    const ox = Number(shot.origin_x) || 0, oy = Number(shot.origin_y) || 0
    emitCuLive({ phase: 'frame', image: img.url, point: { kind: 'cursor', x: Number(shot.cursor_x) || 0, y: Number(shot.cursor_y) || 0 }, meta: { w: pw, h: ph, ox, oy }, ts: Date.now() })
    return { img, w: mw, h: mh, sx: mw ? pw / mw : 1, sy: mh ? ph / mh : 1, ox, oy }
  }
  const visionClick = async (query: string, o: { retry?: boolean; precise?: boolean; anchor?: WechatAnchorKey; acceptPoint?: (fx: number, fy: number) => boolean } = {}): Promise<boolean> => {
    // 锚点命中：同窗口同矩形下搜索框/输入框位置稳定，直接点，省一次 VLM 定位（~0.4~0.6s）；锚点也过区域校验防旧脏坐标点进搜索框
    if (o.anchor) {
      const pt = wechatAnchorGet(anchorKey, o.anchor, rect)
      if (pt && (!o.acceptPoint || o.acceptPoint(pt.x, pt.y))) {
        lastVisionErr = ''
        holdCuPreview(Date.now() + 900)
        const ar = await runStep({ action: 'click', x: pt.x, y: pt.y, ...(hwnd ? { hwnd } : {}), observe: false })
        if (ar?.ok !== false) return true
      } else if (pt && o.acceptPoint) {
        wechatAnchorDrop(anchorKey, o.anchor, opts.dataDir)
      }
    }
    const tryOnce = async (): Promise<'ok' | 'notfound' | 'error'> => {
      const shot = await visionShot()
      if (!shot) { lastVisionErr = '窗口截图失败'; return 'error' }
      holdCuPreview(Date.now() + 2500)
      const loc: { found: boolean; rel_x?: number; rel_y?: number; error?: string } = await locateElementByVision(cfgStore, {
        imageDataUrl: shot.img.url, width: shot.w, height: shot.h, query, precise: !!o.precise,
      }).catch((e: any) => ({ found: false, error: String(e?.message || e) }))
      holdCuPreview(Date.now() + 900)
      if (!loc?.found) {
        const err = String(loc?.error || '')
        lastVisionErr = err || '视觉模型未定位到目标'
        return err ? 'error' : 'notfound'
      }
      lastVisionErr = ''
      const fx = shot.ox + Math.round(Number(loc.rel_x) * shot.sx)
      const fy = shot.oy + Math.round(Number(loc.rel_y) * shot.sy)
      if (o.acceptPoint && !o.acceptPoint(fx, fy)) {
        lastVisionErr = '定位点不在目标合理区域'
        return 'notfound'
      }
      const cr = await runStep({ action: 'click', x: fx, y: fy, ...(hwnd ? { hwnd } : {}), observe: false })
      if (cr?.ok === false) { lastVisionErr = String(cr.summary || '点击失败'); return 'error' }
      if (o.anchor) wechatAnchorSet(anchorKey, o.anchor, { x: fx, y: fy }, rect, opts.dataDir)
      return 'ok'
    }
    let r = await tryOnce()
    // 模型偶发「没找到」（非接口错误）时换一张新截图再试一次
    if (r === 'notfound' && o.retry) r = await tryOnce()
    return r === 'ok'
  }
  // 会话标题核验：确认进入目标会话才允许继续发送（防误发）；窄条失败最多再回退整窗核验一次（全程最多 2 次 VL 判定）。
  const verifySession = async (narrowOnly = false): Promise<boolean> => {
    await new Promise((r) => setTimeout(r, 80))
    // 快路径：标题区 1:1 原分辨率下发不缩放。裁剪范围取宽 14%~56%（兼容 QQ 窄侧栏标题在 ~16% 与微信宽侧栏标题在 ~28%），
    // 高 ≤80px；旧版 x 从 25% 起会把 QQ 在 16% 处的标题裁掉，或把 73% 宽压到 960px 把字压糊，导致窄条必败白重判整窗。
    if (rect) {
      const hx = Math.round(rect.ox + rect.w * 0.14)
      const hy = Math.round(rect.oy)
      const hw = Math.max(360, Math.round(rect.w * 0.42))
      const hh = Math.min(80, Math.max(52, Math.round(rect.h * 0.05)))
      holdCuPreview(Date.now() + 1200)
      const hs = await cuDaemonCall({ action: 'screen', x: hx, y: hy, w: hw, h: hh, modelw: Math.min(1600, hw), modelq: 90, model_only: true, preview_only: true }).catch(() => null)
      const hUrl = hs?.model_b64 ? `data:image/jpeg;base64,${String(hs.model_b64)}` : ''
      if (hUrl) {
        const hv = await cuDecide(cfgStore, {
          question: `这是${label}聊天窗口顶部会话标题区的原分辨率截图。图中顶部会话名称是否与「${m}」逐字一致（完全一致才答 yes；正在搜索结果页/通讯录或明显是别的名字才答 no）？`,
          imageUrl: hUrl, timeoutMs: 2800,
        })
        logCuDecideUsage(logUsage, convId, hv)
        if (isDecideConfirmed(hv)) return true
      }
    }
    if (narrowOnly) return false
    const shot = await visionShot()
    if (!shot) return false
    const verdict = await cuDecide(cfgStore, { question: `当前${label}窗口是否已进入与「${m}」的聊天会话（聊天面板顶部标题显示为「${m}」，而不是搜索结果页、通讯录或其它会话）？`, imageUrl: shot.img.url, timeoutMs: 4000 })
    logCuDecideUsage(logUsage, convId, verdict)
    return isDecideConfirmed(verdict)
  }
  // 搜索后进入会话：回车优先（多数聊天软件搜索框输入后回车即进首个匹配会话），
  // 核验没过再视觉点结果行兜底。
  const enterAfterSearch = async (): Promise<boolean> => {
    await runStep({ action: 'type', text: m, clear: true, hwnd, observe: false })
    await new Promise((r) => setTimeout(r, 280))
    await runStep({ action: 'key', keys: '{ENTER}', hwnd, observe: false })
    if (await verifySession()) return true
    // 回车未进目标会话时才做一次放大精定位点结果行（不反复多轮重试）
    const picked = await visionClick(`搜索结果列表中名为「${m}」的联系人或会话项（不要点无关项或历史消息）`, { retry: false, precise: true })
    if (!picked) await runStep({ action: 'key', keys: '{ENTER}', hwnd, observe: false })
    return await verifySession()
  }
  // 1) 已在目标会话直发（最重要）：不管是不是本技能刚发过（含用户手动切到「我的手机」、重启后首次发），先花一次窄条判定看顶部标题是否已是目标会话；
  //    是则直接进入输入框打字，绝不搜索也不点左侧列表。narrowOnly=true 保证这里只做一次轻量窄条判定、不触发整窗兜底。
  let entered = false
  if (rect) {
    entered = await verifySession(true)
    if (entered) lastChatSent = anchorKey ? { key: anchorKey, match: m, ts: Date.now() } : lastChatSent
  }
  // 2) 同会话续发缓存兜底（rect 缺失时仍能复用近期会话）
  if (!entered && anchorKey && lastChatSent && lastChatSent.key === anchorKey && lastChatSent.match === m && Date.now() - lastChatSent.ts < 10 * 60_000) {
    if (await verifySession(true)) entered = true
  }
  // 3) 左侧列表直接可见目标 → 只做一次快速定位尝试（坐标必须落在左侧列表区 ≤40% 宽内），不命中直接走搜索，不再反复粗/精定位来回点
  const listQuery = `左侧聊天/联系人列表中名为「${m}」的会话项（只点列表里已经可见的项；当前不在聊天列表或看不到该项就返回找不到）`
  if (!entered && await visionClick(listQuery, {
    precise: false, retry: false,
    ...(rect ? { acceptPoint: (fx: number) => fx <= rect.ox + rect.w * 0.4 } : {}),
  })) {
    entered = await verifySession()
  }
  // 4) 搜索框锚点已缓存 → 直接点锚点（失败作废锚点回落完整定位流程）
  if (!entered) {
    const searchAnchor = wechatAnchorGet(anchorKey, 'search', rect)
    if (searchAnchor && (!rect || (searchAnchor.y <= rect.oy + rect.h * 0.35))) {
      await runStep({ action: 'click', x: searchAnchor.x, y: searchAnchor.y, ...(hwnd ? { hwnd } : {}), observe: false })
      entered = await enterAfterSearch()
      if (!entered) wechatAnchorDrop(anchorKey, 'search', opts.dataDir)
    }
  }
  // 5) 完整视觉流程：定位搜索框（区域护栏：必须在上 35%、左 40% 区域，防 VL 点偏到别处）→ 清空旧内容 → 输入联系人 → 进入会话
  const searchRegion = rect ? ((fx: number, fy: number) => fy <= rect.oy + rect.h * 0.35 && fx <= rect.ox + rect.w * 0.4) : undefined
  if (!entered) {
    let searchOk = await visionClick(`${label} 窗口左上角聊天列表顶部的「搜索」输入框（不是右侧聊天内容区，找不到就返回 not found）`, { retry: false, anchor: 'search', precise: true, ...(searchRegion ? { acceptPoint: searchRegion } : {}) })
    if (!searchOk) {
      searchOk = await visionClick(`${label} 聊天列表顶部的搜索框`, { retry: false, anchor: 'search', precise: false, ...(searchRegion ? { acceptPoint: searchRegion } : {}) })
    }
    if (!searchOk) {
      const fr = await visionShot()
      return { ok: false, summary: `未能定位${label}搜索框`, for_model: `视觉定位未能在当前${label}窗口找到搜索框${lastVisionErr ? `（原因：${lastVisionErr}）` : ''}。当前窗口未必是登录页，请查看附图确认界面状态；不要凭猜测改用坐标乱点。`, model_images: fr ? [fr.img] : [], images: fr ? [fr.img.url] : [], elapsed_ms: Date.now() - t0 }
    }
    entered = await enterAfterSearch()
    if (!entered) {
      const fr2 = await visionShot()
      return { ok: false, summary: `未能确认进入「${m}」会话`, for_model: `视觉核验未确认进入${label}「${m}」聊天会话，已中止发送以防误发。请查看附图后重试。`, model_images: fr2 ? [fr2.img] : [], images: fr2 ? [fr2.img.url] : [], elapsed_ms: Date.now() - t0 }
    }
  }
  // 点击底部输入框聚焦：坐标必须在窗口下半部（y ≥ oy+0.5h），防 VL 或脏锚点把焦点点到上方搜索框；
  // 锚点/视觉未命中直接点窗口右下输入区几何兜底坐标（chat pane 底部偏右，绝不放任焦点停在搜索框）。
  const inputRegion = rect ? ((_fx: number, fy: number) => fy >= rect.oy + rect.h * 0.5) : undefined
  const inputClicked = await visionClick('聊天窗口下半部分底部的消息输入框（输入文字区域，不是顶部搜索框）', { retry: false, anchor: 'input', precise: false, ...(inputRegion ? { acceptPoint: inputRegion } : {}) })
  if (!inputClicked && rect) {
    const rc = rect
    if (rc.w > 0 && rc.h > 0) {
      const gx = Math.round(rc.ox + rc.w * 0.62), gy = Math.round(rc.oy + rc.h * 0.9)
      await runStep({ action: 'click', x: gx, y: gy, ...(hwnd ? { hwnd } : {}), observe: false })
    }
  }
  // 多条消息在同一个会话里连续发：每条一次 daemon 原子 type(clear=true, enter=true) 完成 Ctrl+A 清草稿 + Unicode 输入 + 回车提交
  // （原先 key Ctrl+A → sleep → type → key Enter 四次 IPC 调用压成一次本地连续执行，输入与回车之间不再隔任何网络/编排缝隙）。
  for (let i = 0; i < msgList.length; i++) {
    holdCuPreview(Date.now() + 1500)
    const tr = await runStep({ action: 'type', text: msgList[i] ?? '', clear: true, enter: true, hwnd, observe: false })
    if (tr?.ok === false) {
      return { ok: false, sentCount: i, summary: `第 ${i + 1} 条消息输入或发送失败（已发 ${i} 条）`, for_model: `「${msgList[i]}」输入/回车提交未确认完成，已停止以防发乱。已确认发出 ${i} 条。请查看最新画面确认底部输入框状态，勿盲目全流程重发。`, elapsed_ms: Date.now() - t0 }
    }
    if (i < msgList.length - 1) await new Promise((r) => setTimeout(r, 180))
  }
  // 等气泡渲染（~180ms）+ 截图（~200ms）后交判定模型核对；不跑全屏 watch（小气泡占全屏不足 0.5%，判「无变化」白等）
  await new Promise((r) => setTimeout(r, 180))
  const doneShot = await visionShot()
  const doneImg = doneShot?.img || null
  let verified = false
  if (doneImg) {
    const lastQ = `「${t.slice(0, 60)}」`
    const q = msgList.length > 1
      ? `${label}聊天消息区是否已经显示出刚发送的这 ${msgList.length} 条消息（最后一条是${lastQ}，都在对话消息气泡中，而非底部输入框里）？`
      : `${label}聊天消息区是否已经显示出刚发送的消息${lastQ}（在对话消息气泡中，而非底部输入框里）？`
    const v = await cuDecide(cfgStore, { question: q, imageUrl: doneImg.url, timeoutMs: 3500 })
    logCuDecideUsage(logUsage, convId, v)
    verified = isDecideConfirmed(v)
  }
  if (verified && anchorKey) lastChatSent = { key: anchorKey, match: m, ts: Date.now() }
  const sentDesc = msgList.length > 1
    ? ` ${msgList.length} 条消息（${msgList.map((x) => `「${x.slice(0, 24)}」`).join('、')}）`
    : `「${msgList[0]}」`
  return {
    ok: true, verified, submitted: true, messages: msgList,
    reply: verified ? `已在${label}「${m}」会话中发送${sentDesc}，并通过视觉核验确认消息已出现在聊天区。` : '',
    summary: verified ? `已给「${m}」发送消息` : `已给「${m}」提交消息（待确认）`,
    for_model: verified
      ? `已在${label}「${m}」会话中发送${sentDesc}，视觉核验通过。任务已完成，请直接汇报，不要重复发送。`
      : `已尝试在${label}「${m}」会话发送${sentDesc}并回车，但画面未确认到气泡。**不要重新调用发送技能全流程找人**；请先查看最新附图对症补一步：若正文还在底部输入框里，直接对底部输入框按 key(keys="enter")；若正文误进了顶部搜索框，先点击底部输入框区域再用 type(text=原文, clear=true, enter=true) 输入发送；若气泡其实已在只是漏判，直接汇报完成。`,
    label: `桌面 › ${label}发消息`,
    model_images: doneImg ? [doneImg] : [], images: doneImg ? [doneImg.url] : [], elapsed_ms: Date.now() - t0,
  }
}

async function runComputerUseInner(args: Cfg, convId = '', optsDataDir = '', cfgStore?: ConfigStore, logUsage?: (entry: Cfg) => void): Promise<Cfg> {
  if (process.platform !== 'win32') {
    return { ok: false, summary: '仅支持 Windows', for_model: 'computer use 桌面操控目前仅支持 Windows。请说明这一限制，不要用其它工具假装完成。' }
  }
  const unwrapped = unwrapSingleStepBatch(args)
  args = unwrapped.args
  let action = String(args.action || '').toLowerCase()
  if (!action) return { ok: false, summary: '缺 action', for_model: 'cu_desktop 需要 action 参数。' }
  if (!CU_KNOWN_ACTIONS.has(action)) {
    return { ok: false, summary: '未知动作', for_model: `cu_desktop 不支持动作 ${action}。` }
  }
  const t0 = Date.now()
  if (action === 'vfs') {
    const vr = vfsOp({
      dataDir: optsDataDir, convId, op: String(args.op || 'read'),
      path: args.path !== undefined ? String(args.path) : undefined,
      content: args.content !== undefined ? String(args.content) : (args.text !== undefined ? String(args.text) : undefined),
      old_text: args.old_text !== undefined ? String(args.old_text) : undefined,
      new_text: args.new_text !== undefined ? String(args.new_text) : undefined,
      query: args.query !== undefined ? String(args.query) : undefined,
    })
    return { ok: vr.ok, summary: vr.text.slice(0, 60), for_model: vr.text, label: '桌面 › 任务笔记(VFS)', elapsed_ms: Date.now() - t0 }
  }
  if (action === 'find_file') {
    const fr = findLocalFiles(String(args.query || args.text || args.target || ''))
    return { ok: fr.ok, summary: fr.ok ? `找到 ${fr.files.length} 个文件` : '未找到文件', for_model: fr.text, label: '桌面 › 查找本地文件', elapsed_ms: Date.now() - t0 }
  }
  if (action === 'open_url') {
    let u = String(args.url || args.text || args.target || '').trim()
    if (!u) return { ok: false, summary: '缺少网址', for_model: 'open_url 需要 url 参数（http/https 网址）。', elapsed_ms: Date.now() - t0 }
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(u)) u = 'https://' + u
    let validHttp = false
    try { const pu = new URL(u); validHttp = pu.protocol === 'http:' || pu.protocol === 'https:' } catch { validHttp = false }
    if (!validHttp) return { ok: false, summary: '网址协议无效', for_model: `open_url 只支持 http/https 网址，收到「${u.slice(0, 80)}」，未打开。`, elapsed_ms: Date.now() - t0 }
    const opened = await new Promise<{ ok: boolean; err: string }>((resolve) => {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', u], (err) => resolve(err ? { ok: false, err: String(err.message || err) } : { ok: true, err: '' }))
    })
    if (!opened.ok) return { ok: false, summary: '打开网址失败', for_model: `系统未能打开网址「${u}」：${opened.err}。`, elapsed_ms: Date.now() - t0 }
    await new Promise((res) => setTimeout(res, 700))
    return {
      ok: true,
      summary: `已用默认浏览器打开网址 ${u.slice(0, 80)}`,
      for_model: `已通过系统默认浏览器打开网址「${u}」。请查看最新截图确认页面已加载（若页面未就绪可短 wait 后看新图）。`,
      label: '桌面 › 打开网址',
      elapsed_ms: Date.now() - t0,
    }
  }
  // 目标级技能：一次调用完成「聚焦应用→登录守候→搜索联系人→核对会话→发送验证」本地状态机
  if (action === 'send_message') {
    return executeSendMessageSkill(args, {
      run: (a) => runComputerUse({ __skipPanelShot: true, ...a }, { convId, dataDir: optsDataDir, cfgStore, logUsage }),
      ...(cfgStore ? { visualSend: (o: { appName: string; hwnd: number; match: string; messages: string[] }) => executeVisualChatSend({ appName: o.appName, hwnd: o.hwnd, match: o.match, messages: o.messages, convId, dataDir: optsDataDir, cfgStore, logUsage, t0 }) } : {}),
      convId, dataDir: optsDataDir, cfgStore,
    })
  }
  // 通用文件剪贴板原语参数校验：key(files=[...]) 或 clipboard(files=[...]) 指定本机文件时先确认路径存在，
  // 不存在的路径在本地 0ms 拒绝、绝不按键也不写剪贴板（与目标软件无关，微信/QQ/钉钉/浏览器/文件夹通用）。
  if (action === 'key' || action === 'clipboard') {
    const fileList = Array.isArray(args.files) ? args.files.map((x: any) => String(x || '').trim()).filter(Boolean) : []
    if (fileList.length) {
      const missing = fileList.filter((p: string) => { try { return !existsSync(p) || !statSync(p).isFile() } catch { return true } })
      if (missing.length) {
        return {
          ok: false, missing_files: missing,
          summary: `找不到文件（未执行按键/剪贴板写入）`,
          for_model: `以下本机文件路径不存在：\n${missing.join('\n')}\n未执行任何按键或剪贴板写入。请先确认真实完整路径（桌面通常在 C:\\Users\\<用户名>\\Desktop）后再操作，严禁谎称已发送文件或用坐标 drag 拖桌面图标。`,
          elapsed_ms: Date.now() - t0,
        }
      }
      args = { ...args, files: fileList }
    }
  }

  // 第三级感知兜底：视觉模型定位窗口内元素（纯图标 / Canvas / 无文字按钮），返回全屏物理坐标
  if (action === 'look' || action === 'vision_click') {
    const query = String(args.query || args.target || args.text || '').trim()
    if (!query) return { ok: false, summary: '缺少定位描述', for_model: 'look/vision_click 需要 query（如「发送按钮」「右上角设置图标」）。' }
    if (!cfgStore) return { ok: false, summary: '视觉定位不可用', for_model: '缺少配置上下文，无法调用视觉定位。' }
    const targetHwnd = Number(args.hwnd) || 0
    // 默认干净 model_only JPEG（1280q72 内存直出）：不画蓝框、不落整窗 PNG、不跑 SoM UIA；只有显式 annotate/som=true 才画框
    const useSom = args.som === true || args.annotate === true
    const shot = await cuDaemonCall(useSom
      ? { action: 'screen', annotate: true, ...(targetHwnd ? { hwnd: targetHwnd } : {}), ...(args.match ? { match: args.match } : {}) }
      : { action: 'screen', modelw: CU_LOCATOR_MAXW, modelq: 80, model_only: true, ...(targetHwnd ? { hwnd: targetHwnd } : {}), ...(args.match ? { match: args.match } : {}) })
    if (!shot?.ok) return { ok: false, summary: '定位截图失败', for_model: '未能截取目标窗口画面。' }
    const vImg = frameFromShot(shot)
    if (!vImg) return { ok: false, summary: '定位读图失败', for_model: '无法读取窗口截图。' }
    const vW = Number(shot.model_width) || Number(shot.width)
    const vH = Number(shot.model_height) || Number(shot.height)
    const sx = vW ? (Number(shot.width) || vW) / vW : 1
    const sy = vH ? (Number(shot.height) || vH) / vH : 1
    const boxes = useSom && Array.isArray(shot.annotated) ? shot.annotated : []
    // 默认原生高分辨率图粗定位一次即点；仅粗定位未找到时才追加一次放大精定位（实测短标签粗定位已约 3px，自动 precise 白多一次 VL 往返）
    const wantPrecise = action === 'look' ? args.precise !== false : args.precise === true
    let loc = await locateElementByVision(cfgStore, {
      imageDataUrl: vImg.url, width: vW, height: vH, query, precise: wantPrecise,
      boxes: boxes.map((b: any) => ({ id: String(b.id || ''), name: String(b.name || ''), type: String(b.type || '') })),
    })
    if (!loc.found && !wantPrecise && action === 'vision_click') {
      loc = await locateElementByVision(cfgStore, {
        imageDataUrl: vImg.url, width: vW, height: vH, query, precise: true,
        boxes: boxes.map((b: any) => ({ id: String(b.id || ''), name: String(b.name || ''), type: String(b.type || '') })),
      }).catch(() => loc)
    }
    if (!loc.found) {
      return {
        ok: false, summary: `未找到「${query}」`,
        for_model: `视觉定位（${loc.model || 'vision'}）未在窗口中找到「${query}」${loc.error ? `：${loc.error}` : ''}。请确认元素在当前窗口可见，或改用 tree / screenshot 查看当前界面。`,
        model_images: [vImg], images: [vImg.url], elapsed_ms: Date.now() - t0,
      }
    }
    const hitBox = loc.boxId ? boxes.find((b: any) => String(b.id).toLowerCase() === String(loc.boxId).toLowerCase()) : null
    const fx = hitBox ? Math.round(Number(hitBox.x) + Number(hitBox.w) / 2) : Number(shot.origin_x || 0) + Math.round(Number(loc.rel_x) * sx)
    const fy = hitBox ? Math.round(Number(hitBox.y) + Number(hitBox.h) / 2) : Number(shot.origin_y || 0) + Math.round(Number(loc.rel_y) * sy)
    if (action === 'look') {
      return {
        ok: true, summary: `已定位「${query}」 (${fx}, ${fy})`,
        for_model: `视觉定位（${loc.model}）找到「${query}」：全屏物理坐标 (${fx}, ${fy})。可直接用 click(x=${fx}, y=${fy}) 点击，或直接用 action=vision_click(query=...) 一步定位并点击。`,
        model_images: [vImg], images: [vImg.url], elapsed_ms: Date.now() - t0,
      }
    }
    const clickHwnd = Number(args.hwnd || targetHwnd || shot.hwnd || 0) || 0
    const clickPoint = async (px: number, py: number): Promise<Cfg> =>
      runComputerUseInner({
        action: 'click', x: px, y: py,
        observe: args.observe !== false,
        observe_budget_ms: 320, observe_stable_ms: 80, observe_quiet_ms: 120,
        ...(clickHwnd ? { hwnd: clickHwnd } : {}),
        ...(args.match ? { match: args.match } : {}),
      }, convId, optsDataDir, cfgStore, logUsage)
    const r1 = await clickPoint(fx, fy)
    // 显式 opt-in 的自愈重定位（默认关闭）：画面无变化只作为提示信息如实返回给模型，由模型结合语义决定下一步
    if (args.retry_on_miss === true && !loc.boxId && !loc.refined && r1?.ok !== false && r1?.observe_changed === false) {
      const fine = await refineLocateByVision(cfgStore, { imageDataUrl: vImg.url, width: vW, height: vH, query }, { x: Number(loc.rel_x) || 0, y: Number(loc.rel_y) || 0 }).catch(() => null)
      if (fine) {
        const fx2 = Number(shot.origin_x || 0) + Math.round(fine.x * sx)
        const fy2 = Number(shot.origin_y || 0) + Math.round(fine.y * sy)
        if (Math.abs(fx2 - fx) > 2 || Math.abs(fy2 - fy) > 2) {
          const r2 = await clickPoint(fx2, fy2)
          if (r2?.interrupted === 'human_takeover') return r2
          if (r2?.ok !== false) {
            return {
              ...r2,
              summary: `${String(r2.summary || '点击完成')}（首次点空，已放大重定位自愈）`,
              for_model: `【自愈重定位】首次按粗定位 (${fx},${fy}) 点击后画面无变化，已放大重定位到 (${fx2},${fy2}) 并重新点击，请以最新画面为准。${String(r2.for_model || '')}`,
            }
          }
        }
      }
    }
    return r1
  }

  /* until：条件轮询（freefall 快速决策模型的落地形态）。把「截图→思考→再截图」的 N 次完整模型轮
     压成一次工具调用：本地 watch/UIA 控件表持续取证，画面或控件有变化才花几百 token 问决策模型「条件满足了吗」；
     静态画面（登录页空等）零 LLM 纯本地守候，决策失败/低置信保守视为未满足，超时交还规划模型。 */
  if (action === 'until') {
    const condition = String(args.condition || '').trim()
    if (!condition) {
      return { ok: false, summary: '缺判定条件', for_model: 'until 需要 condition 参数：用自然语言描述要等的目标状态（如「出现登录成功字样」「聊天列表里出现刚发的消息」）。' }
    }
    if (!cfgStore) return { ok: false, summary: '条件轮询不可用', for_model: '缺少配置上下文，无法运行条件轮询。' }
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 30_000, 3_000), 90_000)
    let deadline = Date.now() + timeoutMs
    const maxChecks = 10
    const cfgNow = loadConfig(cfgStore)
    // RPM 闸门要按「cuDecide 实际会用的模型」所属运营商判断（通常是 cu_aux_model 的运营商，不是主模型运营商）
    const prov = pickCuDecideModel(cfgNow)?.prov || null
    let checks = 0
    let probes = 0
    let lastFrame: { url: string; path: string } | null = null
    let lastText = ''
    let lastProbeKey = ''
    let lastWatchFp = ''
    let rpmBlocked = false
    const cuChangingAreas: number[][] = []
    let lastElementsSig = ''
    let animSkips = 0
    let lastWaitEmitAt = 0
    const emitWaiting = (detail: string, force = false) => {
      const now = Date.now()
      if (!force && now - lastWaitEmitAt < 2000) return
      lastWaitEmitAt = now
      emitCuLive({ phase: 'waiting', conv_id: convId, action: 'until', detail, ts: now })
    }
    // 同一条件反复守候未满足的会话级熔断（自主性）：模型把 until 当状态机顶死时，
    // 第二次起明确禁止原样重试，必须先确认现状/换方法。命中成功后清零。
    const untilKey = `${convId}|${condition.replace(/\s+/g, '').slice(0, 80)}`
    const prevUnmet = untilUnmetCount.get(untilKey) || 0
    const quietExit = cuGateQuietScope(args.quiet === true)
    try {
    while (Date.now() < deadline) {
      // 判定用帧保持 1280q72（微信等小字标题/消息需要清晰度；实测 960q55 会让会话标题核验出现误判）
      const w = await cuDaemonCall({ action: 'watch', timeout_ms: Math.min(2500, Math.max(500, deadline - Date.now())) }).catch(() => null)
      if (w?.interrupted === 'human_takeover') {
        return {
          ok: false, interrupted: 'human_takeover', takeover_kind: w.takeover_kind || '',
          summary: '已暂停：用户接管了电脑',
          for_model: '条件轮询期间检测到用户手动操作了电脑，已立即暂停。请勿重试；请先向用户说明已暂停，待确认后再继续。',
          elapsed_ms: Date.now() - t0,
        }
      }
      if (!w) break
      const img = w.changed ? readFrameImage(w.model_path || w.path) : null
      if (img) lastFrame = img
      // 画面是否真的变了：watch 自身帧差，或与上一轮指纹比对（变化恰好发生在 OCR/控件树取证期间时 watch 看不到）
      let frameChanged = !!w.changed
      try {
        if (!frameChanged && w.fpdata && lastWatchFp) {
          frameChanged = fpDiffRatio(Buffer.from(String(w.fpdata), 'base64'), Buffer.from(lastWatchFp, 'base64')) >= 0.03
        }
      } catch { frameChanged = true }
      if (w.fpdata) lastWatchFp = String(w.fpdata)
      // 省时间：首轮必须取证建立基线；之后画面没变就不跑全屏 OCR（~1s）+ 控件树（~0.3s），直接续等
      if (!frameChanged && probes > 0) {
        emitWaiting(`等待「${condition.slice(0, 40)}」· 画面无变化（${Math.round((Date.now() - t0) / 1000)}s/${Math.round(timeoutMs / 1000)}s）`)
        await new Promise((r) => setTimeout(r, 250))
        continue
      }
      probes++
      // 纯 UIA 控件表 + 窗口标题取证（零 OCR）；自绘界面无控件文字时由决策模型直接看画面帧判定
      let uiaText = ''
      let uiaItemsNow: any[] = []
      const treeReq: Cfg = args.match ? { match: String(args.match) } : lastTreeHwnd ? { hwnd: lastTreeHwnd } : {}
      try {
        const tr = await cuDaemonCall({ action: 'tree', ...treeReq })
        if (tr?.hwnd) lastTreeHwnd = Number(tr.hwnd) || lastTreeHwnd
        uiaItemsNow = Array.isArray(tr?.items) ? tr.items : []
        uiaText = `${String(tr?.window || '')}\n${tr?.all_text || uiaItemsNow.slice(0, 60).map((it: any) => String(it.name || '')).join(' ')}`
      } catch { /* 控件树失败时仅靠画面帧判据 */ }
      // 证据兜底：tree 读空时不要让证据通道瘫痪——
      // match 模式：先按标题定位 hwnd 改按句柄重试（同名 Electron 窗口 UIA 忙时按 hwnd 更稳）；
      // hwnd 模式（陈旧句柄）：回退前台窗口重读。
      if (!uiaItemsNow.length && args.match) {
        try {
          const wl = await cuDaemonCall({ action: 'windows', match: String(args.match) })
          const hit = (Array.isArray(wl?.windows) ? wl.windows : []).find((x: any) => String(x.title || '').includes(String(args.match)))
            || (Array.isArray(wl?.windows) ? wl.windows : [])[0]
          if (hit?.hwnd) {
            const tr1b = await cuDaemonCall({ action: 'tree', hwnd: Number(hit.hwnd) })
            if (tr1b?.hwnd) lastTreeHwnd = Number(tr1b.hwnd) || lastTreeHwnd
            uiaItemsNow = Array.isArray(tr1b?.items) ? tr1b.items : []
            uiaText = `${String(tr1b?.window || '')}\n${tr1b?.all_text || uiaItemsNow.slice(0, 60).map((it: any) => String(it.name || '')).join(' ')}`
          }
        } catch { /* ignore */ }
      }
      if (!uiaItemsNow.length && treeReq.hwnd) {
        try {
          const tr2 = await cuDaemonCall({ action: 'tree' })
          if (tr2?.hwnd) lastTreeHwnd = Number(tr2.hwnd) || lastTreeHwnd
          uiaItemsNow = Array.isArray(tr2?.items) ? tr2.items : []
          uiaText = `${String(tr2?.window || '')}\n${tr2?.all_text || uiaItemsNow.slice(0, 60).map((it: any) => String(it.name || '')).join(' ')}`
        } catch { /* ignore */ }
      }
      // 决策必须有画面证据：watch 无变化时 img 为空，主动补截一帧，否则决策模型只能瞎猜保守拒绝
      let decideImg = img
      if (!decideImg) {
        try {
          const fr = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 72, model_only: true })
          decideImg = frameFromShot(fr); if (decideImg) lastFrame = decideImg
        } catch { /* ignore */ }
      }
      const allText = uiaText.trim()
      if (allText) lastText = allText
      // 人工闸门快速守候：600ms 本地探针（零 LLM token）；优先检测登录窗句柄销毁（<10ms）或目标文字本地命中，
      // 闸门解除后立即对最新画面取证判定，不再回外层 watch 白等 2.5s。
      // 纯模型模式下不启用本地词表闸门快路径——是否守候人工环节由模型自主决策（对齐 freefall/Skydive）
      let gate = isCuFreeMode() ? '' : detectStrongHumanGate(allText)
      if (gate) {
        emitWaiting(`检测到需人工处理（${gate}）· 请在电脑上完成，好了会自动继续，无需回复…`, true)
        const gateDeadline = Date.now() + 600_000
        const gateHwnd = Number(args.hwnd || lastTreeHwnd || 0)
        let gateCleared = false
        let win32Proved = false
        let mainHwnd = 0
        let localHitInGate = ''
        let gateText = allText
        let lastHeavyProbe = 0
        let lastEventTs = Date.now()
        cuGateQuietEnter() // 闸门守候期间面板预览静止（发一次就停），内部事件探针照常
        try {
          while (Date.now() < gateDeadline) {
          // 优先阻塞等待 OS 窗口事件（<5ms 唤醒，零 OCR/UIA 开销）；300ms 无事件再查一次内核窗口状态兜底
          const ev = await cuDaemonCall({ action: 'wait_event', since_ts: lastEventTs, timeout_ms: 300 }).catch(() => null)
          if (ev?.interrupted === 'human_takeover') break
          if (ev?.ts) lastEventTs = Number(ev.ts)
          if (computerUseStatus().aborted_until > Date.now()) break
          // Win32 内核窗口状态（<2ms，不受 Electron UIA 卡顿影响）：登录小窗关闭或同进程出现主大窗即确认
          const gs = await cuDaemonCall({ action: 'gate_state', ...(gateHwnd ? { hwnd: gateHwnd } : {}), ...(args.match ? { match: String(args.match) } : {}) }).catch(() => null)
          if (gs?.state === 'gate_closed' || gs?.state === 'main_window') {
            gateCleared = true
            win32Proved = true
            mainHwnd = Number(gs.hwnd) || 0
            break
          }
          // 窗口事件触发或每 1.2s 兜底补一次文字探针（覆盖网页内登录等无窗口句柄变化的场景）
          if (ev?.fired || Date.now() - lastHeavyProbe >= 1200) {
            lastHeavyProbe = Date.now()
            const p2 = await probeLocalUiText({ match: args.match, hwnd: gateHwnd || undefined })
            const text2 = `${p2.window}\n${p2.uiaText}`
            if (text2.trim()) gateText = text2
            const hit2 = matchConditionLocally(condition, text2)
            if (p2.windowGone || hit2 || !detectStrongHumanGate(text2)) {
              gateCleared = true
              localHitInGate = hit2 || ''
              break
            }
          }
          emitWaiting(`等待人工处理（${gate}）· ${Math.round((Date.now() - t0) / 1000)}s，完成后自动继续…`)
          }
        } finally { cuGateQuietExit() }
        if (gateCleared) {
          await resumeAfterHumanGate()
          emitWaiting('人工处理已完成 · 正在核对登录后界面…', true)
          // Win32 已证实登录窗切换时跳过慢速 UIA 遍历（避免再等 2.5s 超时），只补一张截图
          const p3 = await probeLocalUiText({ match: args.match, hwnd: mainHwnd || undefined, skipUia: win32Proved })
          const text3 = `${p3.window}\n${p3.uiaText}`
          if (text3.trim()) lastText = text3
          const shotHwnd = mainHwnd || p3.hwnd
          const fr = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 72, model_only: true, ...(shotHwnd ? { hwnd: shotHwnd } : {}) }).catch(() => null)
          const doneImg = frameFromShot(fr) || lastFrame
          if (doneImg) lastFrame = doneImg
          if (shotHwnd) lastTreeHwnd = shotHwnd
          const treeBrief = p3.uiaCount >= 3
            ? `\n当前窗口(hwnd=${p3.hwnd})已读取 ${p3.uiaCount} 个控件：${p3.uiaText.split('\n').filter(Boolean).slice(0, 20).join('；')}。可直接 click(target="e编号"或"控件文字")，禁止重复 focus_app。`
            : ''
          const hit3 = localHitInGate || matchConditionLocally(condition, text3)
            || (win32Proved && /登录|主界面|进入|打开/.test(condition) ? '主窗口已就绪' : '')
          if (hit3) {
            untilUnmetCount.delete(untilKey)
            return {
              ok: true, met: true,
              summary: `登录完成且本地命中「${hit3}」 · ${Date.now() - t0}ms`,
              for_model: `【轮询完成】人工处理已完成，屏幕已出现「${hit3}」（本地判定，零模型消耗，${Date.now() - t0}ms）。${treeBrief || '请立即继续下一步，不要重复等待或重复 focus_app。'}`,
              model_images: doneImg ? [doneImg] : [], images: doneImg ? [doneImg.url] : [],
              elapsed_ms: Date.now() - t0,
            }
          }
          if (doneImg && !(prov && providerSlotWait(providerReqKey(prov), providerRpm(prov)) > 10)) {
            emitWaiting(`登录后界面核对 · 第 ${checks + 1} 次决策判定…`, true)
            const ans = await cuDecide(cfgStore, { question: condition, contextText: lastText.slice(0, 3000), imageUrl: doneImg.url })
            checks++
            logCuDecideUsage(logUsage, convId, ans, String(cfgNow.model || ''))
            if (isDecideConfirmed(ans)) {
              untilUnmetCount.delete(untilKey)
              return {
                ok: true, met: true,
                summary: `登录完成且条件已满足（${checks} 次判定 · ${Date.now() - t0}ms）`,
                for_model: `【轮询完成】人工处理已完成，条件「${condition}」已满足（决策判定：${ans.reason || '判据成立'}）。请立即继续下一步。`,
                model_images: [doneImg], images: [doneImg.url],
                elapsed_ms: Date.now() - t0,
              }
            }
          }
          lastProbeKey = ''
          deadline = Date.now() + Math.min(timeoutMs, 30_000)
          continue
        }
        gate = detectStrongHumanGate(gateText)
        if (!gate) continue
      }
      // 关键省 token：画面与全量文字都没变才跳过本轮判定；probeKey 覆盖全部文本（不只前 200 字，防目标变化被截掉）
      const probeKey = `${allText.length}:${textHash(allText)}`
      const unchanged = probes > 1 && probeKey === lastProbeKey && !frameChanged
      lastProbeKey = probeKey
      if (unchanged) {
        emitWaiting(`等待「${condition.slice(0, 40)}」· 画面无变化（${Math.round((Date.now() - t0) / 1000)}s/${Math.round(timeoutMs / 1000)}s）`)
        continue
      }
      // 零 token 快速通道：条件里点名的界面文字已在 UIA 控件表中出现，直接判定完成，不再调用决策模型
      const localHit = matchConditionLocally(condition, allText)
      if (localHit) {
        untilUnmetCount.delete(untilKey)
        return {
          ok: true, met: true,
          summary: `条件已满足（本地文字命中「${localHit}」 · ${Date.now() - t0}ms）`,
          for_model: `【轮询完成】条件「${condition}」已在屏幕文字中直接命中「${localHit}」（本地判定，零模型消耗，${Date.now() - t0}ms）。请立即继续下一步，不要重复等待。`,
          model_images: lastFrame ? [lastFrame] : [], images: lastFrame ? [lastFrame.url] : [],
          elapsed_ms: Date.now() - t0,
        }
      }
      // 界面仍在加载/连接中时跳过决策模型（既省 5s 往返，又避免把加载页误判成已登录）
      if (/网络连接中|加载中|正在登录|正在连接|请稍候|初始化中/i.test(allText)) {
        emitWaiting(`等待「${condition.slice(0, 40)}」· 界面仍在加载中，继续本地守候…`)
        await new Promise((r) => setTimeout(r, 600))
        continue
      }
      // Freefall needs_replan 门控：<2% 的光标/计数器跳动，或同一区域循环动画且控件表未变时，跳过决策模型调用
      const elementsSig = cuElementsSignature(uiaItemsNow)
      const replanGate = shouldSkipExternalReplan({
        changedArea: typeof w.changed_area === 'number' ? w.changed_area : undefined,
        changedRect: Array.isArray(w.changed_rect) ? w.changed_rect : undefined,
        elementsSig, prevElementsSig: lastElementsSig, changingAreas: cuChangingAreas,
      })
      lastElementsSig = elementsSig
      // 只跳过「同一控件表不变、同一区域反复循环的背景动画」，且最多连续跳 12 次后仍判一次；
      // <2% 的小面积变化绝不跳过——状态文字/勾选框/小 toast 变化往往 <2%，跳过会在画面静止后永远漏判到超时。
      if (replanGate.reason === 'same_elements_in_changing_area' && frameChanged && animSkips < 12) {
        animSkips++
        emitWaiting(`等待「${condition.slice(0, 40)}」· 背景动画（已跳 ${animSkips} 次），继续本地守候…`)
        await new Promise((r) => setTimeout(r, 250))
        continue
      }
      animSkips = 0
      // 低 RPM 线路窗口已满时继续本地守候，避免 cuDecide 白撞 429
      if (prov && providerSlotWait(providerReqKey(prov), providerRpm(prov)) > 10) {
        rpmBlocked = true
        emitWaiting(`等待「${condition.slice(0, 40)}」· 运营商限流窗口中，继续本地守候…`)
        await new Promise((r) => setTimeout(r, 1500))
        continue
      }
      emitWaiting(`等待「${condition.slice(0, 40)}」· 第 ${checks + 1} 次决策判定…`)
      const ans = await cuDecide(cfgStore, { question: condition, contextText: allText.slice(0, 3000), imageUrl: decideImg?.url })
      checks++
      logCuDecideUsage(logUsage, convId, ans, String(cfgNow.model || ''))
      if (isDecideConfirmed(ans)) {
        untilUnmetCount.delete(untilKey)
        return {
          ok: true, met: true,
          summary: `条件已满足（${checks} 次判定 · ${Date.now() - t0}ms）`,
          for_model: `【轮询完成】条件「${condition}」已满足（决策判定：${ans.reason || '判据成立'}）。${lastFrame ? '已附最新画面。' : ''}请立即继续下一步，不要重复等待。`,
          model_images: lastFrame ? [lastFrame] : [], images: lastFrame ? [lastFrame.url] : [],
          elapsed_ms: Date.now() - t0,
        }
      }
      if (checks >= maxChecks) break
    }
    } finally { quietExit?.() }
    // 同一条件反复守候未满足：第二次起直接给强 guidance（prevUnmet 在循环前已算好）
    const baseForModel = (extra: string) => `【轮询超时】条件「${condition}」在 ${Math.round((Date.now() - t0) / 1000)}s 内未满足（共 ${checks} 次决策判定${rpmBlocked && checks === 0 ? '；期间运营商限流窗口满，一次判定都没能执行' : ''}${lastText ? '，最新屏幕文字：' + lastText.slice(0, 300) : ''}）。${extra}`
    if (prevUnmet >= 1) {
      untilUnmetCount.set(untilKey, prevUnmet + 1)
      return {
        ok: true, met: false,
        summary: `条件未满足（第 ${prevUnmet + 1} 次守候 · ${checks} 次判定 · ${Math.round((Date.now() - t0) / 1000)}s）`,
        for_model: baseForModel('⚠️ 同一条件此前已守候未满足，禁止再次原样调用 until：先 screenshot/tree 确认目标是否其实已在屏上——若在，直接继续下一步操作；若确未达成，请换个方法推进或询问用户，而不是继续空等。'),
        model_images: lastFrame ? [lastFrame] : [], images: lastFrame ? [lastFrame.url] : [],
        elapsed_ms: Date.now() - t0,
      }
    }
    untilUnmetCount.set(untilKey, 1)
    if (untilUnmetCount.size > 300) { const k0 = untilUnmetCount.keys().next().value; if (k0) untilUnmetCount.delete(k0) }
    return {
      ok: true, met: false,
      summary: `条件未满足（${checks} 次判定 · ${Math.round((Date.now() - t0) / 1000)}s）`,
      for_model: baseForModel('请基于最新画面决定：继续等待（可再调 until）、换个方法推进、或询问用户。'),
      model_images: lastFrame ? [lastFrame] : [], images: lastFrame ? [lastFrame.url] : [],
      elapsed_ms: Date.now() - t0,
    }
  }
  // 本地文字断言：校验界面是否出现（或 absent=true 未出现）目标文字，失败即中止批量后续写操作（防发错人/防盲点）
  if (action === 'assert_text') {
    const target = String(args.text || args.target || '').trim()
    const absent = args.absent === true
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 1500, 0), 10_000)
    if (!target) return { ok: false, summary: '缺少断言文字', for_model: 'assert_text 需要 text（要核对的界面文字）。' }
    const compactTarget = target.replace(/\s+/g, '')
    const deadline = Date.now() + timeoutMs
    let found = false
    let visionChecked = false
    do {
      const p = await probeLocalUiText({ match: args.match, hwnd: args.hwnd ? Number(args.hwnd) : undefined })
      const hay = `${p.window}\n${p.uiaText}`.replace(/\s+/g, '')
      if (hay.includes(compactTarget)) { found = true; break }
      // 自绘界面无 UIA 文字：用视觉决策模型看当前窗口画面判定（零 OCR）
      if (p.uiaCount < 3 && !visionChecked && cfgStore && !absent) {
        visionChecked = true
        const shot = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 72, model_only: true, ...(args.hwnd || p.hwnd ? { hwnd: Number(args.hwnd) || p.hwnd } : args.match ? { match: String(args.match) } : {}) }).catch(() => null)
        const img = frameFromShot(shot)
        if (img) {
          const ans = await cuDecide(cfgStore, { question: `当前界面中是否明确显示文字「${target}」？`, imageUrl: img.url, timeoutMs: 5000 })
          logCuDecideUsage(logUsage, convId, ans)
          if (isDecideConfirmed(ans)) { found = true; break }
        }
      }
      if (Date.now() < deadline) await new Promise((r) => setTimeout(r, 200))
    } while (Date.now() < deadline)
    const pass = absent ? !found : found
    return {
      ok: pass,
      summary: pass ? `断言通过（${absent ? '未出现' : '已出现'}「${target}」）` : `断言失败（${absent ? '不应出现' : '未找到'}「${target}」）`,
      for_model: pass
        ? `【断言通过】当前界面已确认${absent ? '未出现' : '出现'}「${target}」（${Date.now() - t0}ms）。`
        : `【断言失败】当前界面${absent ? '不应出现却出现了' : '未找到'}「${target}」。后续写操作已自动中止，请查看当前界面确认状态后换方法，禁止盲目继续输入或发送。`,
      elapsed_ms: Date.now() - t0,
    }
  }
  // 纯本地原子步骤：wait（短等待/画面稳定守候）与 wait_for（UIA 控件表/窗口事件/脏矩形守候，自绘界面可选视觉判定）
  if (action === 'wait') {
    const reqMs = Math.min(Math.max(Number(args.ms ?? args.timeout_ms ?? args.duration_ms ?? 300) || 300, 30), 15_000)
    const waitTarget = String(args.text || args.condition || '').trim()
    if (waitTarget) {
      const wr = await runComputerUseInner({ ...args, action: 'wait_for', text: waitTarget, timeout_ms: reqMs }, convId, optsDataDir, cfgStore, logUsage)
      if (!Array.isArray(wr.model_images) || !wr.model_images.length) {
        const shot = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 68, model_only: true, ...(args.hwnd ? { hwnd: Number(args.hwnd) } : {}) }).catch(() => null)
        const f = shot?.ok ? frameFromShot(shot) : null
        if (f) { wr.model_images = [f]; wr.images = [f.url] }
      }
      const f0 = wr.model_images?.[0]
      wr.for_model = `${String(wr.for_model || wr.summary || '')}${f0 ? `\n最新画面已附，直接看图决定下一步，禁止再调 screenshot。${f0.coord || ''}` : ''}`
      return wr
    }
    const inBatch = args.__skipPanelShot === true
    if (inBatch || reqMs <= 120) {
      await new Promise((r) => setTimeout(r, reqMs))
      return { ok: true, summary: `已等待 ${reqMs}ms`, for_model: `已本地短等 ${reqMs}ms（批量内不单独出图，批次结束统一附画面）。`, elapsed_ms: Date.now() - t0 }
    }
    // 智能等待：只盯当前前台窗口（避免副屏视频/动画拖满超时），画面稳定或持续静止即刻提前返回并附当前帧
    const fg = await cuDaemonCall({ action: 'fg_info' }).catch(() => null)
    const region = fg && Number(fg.w) >= 100 && Number(fg.h) >= 80
      ? { x: Number(fg.x) || 0, y: Number(fg.y) || 0, w: Number(fg.w), h: Number(fg.h) }
      : {}
    const quietMs = Math.min(240, Math.max(120, Math.round(reqMs * 0.25)))
    const w = await cuDaemonCall({
      action: 'watch', ...region, timeout_ms: reqMs, stable_ms: 140, quiet_ms: quietMs,
      always_frame: true, modelw: 1280, modelq: 68,
    }).catch(() => null)
    if (w?.interrupted === 'human_takeover') {
      const frame = frameFromShot(w)
      return {
        ok: false, interrupted: 'human_takeover', takeover_kind: w.takeover_kind || '', summary: '已暂停：用户接管了电脑',
        for_model: `等待期间检测到用户接管电脑（${w.takeover_kind || 'input'}），已暂停。请先向用户说明并等待确认。`,
        model_images: frame ? [frame] : [], images: frame ? [frame.url] : [], elapsed_ms: Date.now() - t0,
      }
    }
    const frame = w?.ok ? frameFromShot(w) : null
    const waited = Number(w?.waited_ms) || 0
    const settled = w?.settled === true
    const changed = w?.changed === true
    const saved = Math.max(0, reqMs - waited)
    return {
      ok: true,
      summary: settled ? `画面已稳定（${waited}ms）` : `已等待 ${waited}ms`,
      for_model: settled
        ? `画面${changed ? '变化后已稳定' : '当前已稳定/无明显变化'}：实际等待 ${waited}ms（请求 ${reqMs}ms，省去 ${saved}ms 死等）。${frame ? '本条已附最新画面，请直接看图核对目标是否已出现（未出现就换方法或传 text 等目标文字），无需再调 screenshot。' : ''}`
        : `已等待 ${waited}ms，画面仍在变化。${frame ? '本条已附最新画面，直接看图判断；确需继续等加载可再调一次短 wait，不要另调 screenshot。' : '可再调一次短 wait。'}${frame?.coord || ''}`,
      label: '桌面 › 等待',
      model_images: frame ? [frame] : [], images: frame ? [frame.url] : [],
      elapsed_ms: Date.now() - t0,
    }
  }
  if (action === 'wait_for') {
    const targetText = String(args.text || args.condition || args.target || '').trim()
    const winMatch = String(args.match || '').trim()
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 5000, 200), 30_000)
    if (!targetText && !winMatch) {
      return { ok: false, summary: '缺少等待目标', for_model: 'wait_for 需要 text（要等出现的界面文字）或 match（要等出现的窗口标题）。' }
    }
    const quietExit = cuGateQuietScope(args.quiet === true)
    try {
    const deadline = Date.now() + timeoutMs
    const compactTarget = targetText.replace(/\s+/g, '')
    const takeoverPause = (extra = ''): Cfg => ({ ok: false, interrupted: 'human_takeover', takeover_kind: '', summary: '已暂停：用户接管了电脑', for_model: `等待期间检测到用户手动操作电脑，已暂停，请等待用户确认。${extra}`, elapsed_ms: Date.now() - t0 })
    // 事件/脏矩形驱动等待：先读一次控件表；未命中则阻塞等脏矩形画面变化，变化后（或每 900ms 兜底）重读控件表
    let probedOnce = false
    let lastProbeAt = Date.now()
    let visionChecked = false
    let lastWaitEmitAt = 0
    const waitEmit = (detail: string, force = false) => {
      const now = Date.now()
      if (!force && now - lastWaitEmitAt < 2000) return
      lastWaitEmitAt = now
      emitCuLive({ phase: 'waiting', conv_id: convId, action: 'wait_for', detail, ts: now })
    }
    waitEmit(`等待「${targetText || winMatch}」…`, true)
    // 读一次控件表/窗口清单取证：返回命中证据、窗口全文（供闸门检测）、控件数、CJK 文字数与窗口句柄
    const probeTarget = async (): Promise<{ evidence: string; gateText: string; uiaCount: number; cjkCount: number; hwndNow: number; uiaSlow: boolean }> => {
      if (targetText) {
        // 未显式传 hwnd/match 时必须探测当前前台窗口（scope='window'），绝不默认绑上次残留的 lastTreeHwnd（否则切到 B 软件后还在 A 软件里找文字）
        const useHwnd = Number(args.hwnd) || 0
        const callTree = async (fg: boolean) => cuDaemonCall({
          action: 'tree',
          ...(fg ? { scope: 'window' } : useHwnd ? { hwnd: useHwnd } : args.match ? { match: String(args.match) } : { scope: 'window' }),
        }).catch(() => null)
        let tr = await callTree(false)
        let items = Array.isArray(tr?.items) ? tr.items : []
        let winText = `${String(tr?.window || '')}\n${String(tr?.all_text || '')}`
        let hwndNow = Number(tr?.hwnd) || 0
        let uiaSlow = tr?.uia_slow === true
        // 显式给的 hwnd 失效/读空且未显式给 match 时，回退当前前台窗口重读一次
        if (!items.length && useHwnd && !args.match) {
          const tr2 = await callTree(true)
          if (Array.isArray(tr2?.items) && tr2.items.length) {
            tr = tr2
            items = tr2.items
            hwndNow = Number(tr2.hwnd) || 0
            winText = `${String(tr2.window || '')}\n${String(tr2.all_text || '')}`
            uiaSlow = tr2?.uia_slow === true
          }
        }
        const names = items.map((it: any) => String(it.name || '')).join('\n')
        const compactNames = `${winText}\n${names}`.replace(/\s+/g, '')
        const cjkCount = (`${winText}\n${names}`.match(/[一-鿿]/g) || []).length
        if (compactNames && compactNames.includes(compactTarget)) return { evidence: `控件树命中「${targetText}」`, gateText: winText, uiaCount: items.length, cjkCount, hwndNow, uiaSlow }
        // 纯模型模式下跳过本地视觉判定：自绘界面由看帧的模型自己判断（下方循环会快速交还），
        // 不再绕道可能被 RT 流量挤爆的判定小模型
        if (items.length < 3 && !visionChecked && cfgStore && !isCuFreeMode()) {
          visionChecked = true
          const shot = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 72, model_only: true, ...(hwndNow ? { hwnd: hwndNow } : args.match ? { match: String(args.match) } : {}) }).catch(() => null)
          const img = frameFromShot(shot)
          if (img) {
            const ans = await cuDecide(cfgStore, { question: `当前界面是否已出现目标「${targetText}」？`, imageUrl: img.url, timeoutMs: 5000 })
            logCuDecideUsage(logUsage, convId, ans)
            if (isDecideConfirmed(ans)) return { evidence: `视觉判定命中「${targetText}」`, gateText: winText, uiaCount: items.length, cjkCount, hwndNow, uiaSlow }
          }
        }
        return { evidence: '', gateText: winText, uiaCount: items.length, cjkCount, hwndNow, uiaSlow }
      }
      const wins = await cuDaemonCall({ action: 'windows', match: winMatch }).catch(() => null)
      if (wins?.ok && Number(wins.count ?? 0) > 0) return { evidence: `窗口「${winMatch}」已出现`, gateText: '', uiaCount: 99, cjkCount: 99, hwndNow: 0, uiaSlow: false }
      return { evidence: '', gateText: '', uiaCount: 99, cjkCount: 99, hwndNow: 0, uiaSlow: false }
    }
    while (Date.now() < deadline) {
      const tk = getCuPerception().status().takeover
      if (tk) return takeoverPause()
      let evidence = ''
      let gateText = ''
      if (!probedOnce) {
        const p = await probeTarget()
        evidence = p.evidence
        gateText = p.gateText
        probedOnce = true
        // 纯模型模式 + 自绘界面（无 UIA 文字）+ 文本未命中：不把判定卡死在可能被 RT 流量挤爆的判定小模型上——
        // 快速交还给能看画面的模型自己判断（Skydive 式），否则 QQ NT 这类全自绘窗口会把 wait_for 空等到超时（实测 2026-12-22）。
        // 「自绘」判据二选一：①控件 <3 个；②等的是中文目标但全窗口中文 <5 字（QQ 会暴露若干无名义控件凑数，单看控件数会漏判）
        const cjkTarget = /[一-鿿]/.test(compactTarget)
        if (!evidence && !p.uiaSlow && p.hwndNow && isCuFreeMode() && targetText && (p.uiaCount < 3 || (cjkTarget && p.cjkCount < 5))) {
          if (args.__inBatch) {
            return {
              ok: true, met: false, pause_visual: true,
              summary: '自绘界面本地探针不可读，交回画面',
              for_model: `【自绘界面检查点】本地文字探针在自绘窗口（UIA 控件 ${p.uiaCount} 个）读不到「${targetText}」，本段在此正常暂停并把后续步骤留给画面判断（不是执行报错）。请直接看本批返回的最新截图判断目标是否已出现：已出现就直接继续剩余步骤，不要重做前面已成功的步骤。`,
              elapsed_ms: Date.now() - t0,
            }
          }
          return {
            ok: false, met: false,
            summary: '自绘界面本地探测不到目标',
            for_model: `【自绘界面】目标窗口是自绘渲染（UIA 控件 ${p.uiaCount} 个、中文文字 ${p.cjkCount} 字），本地探测不到「${targetText}」。请直接 screenshot(hwnd=${p.hwndNow}) 查看最新画面自行确认并继续操作（目标多半是无文字图标，如 QQ「联系人」在左侧栏）；若画面里确未出现，可再次 wait_for 长等（timeout_ms≥15000）。`,
            elapsed_ms: Date.now() - t0,
          }
        }
      }
      if (evidence) {
        return { ok: true, met: true, summary: `已等到目标（${Date.now() - t0}ms）`, for_model: `【等待完成】${evidence}，本地守候耗时 ${Date.now() - t0}ms，可继续后续步骤。`, elapsed_ms: Date.now() - t0 }
      }
      // 人工闸门快路径（对齐 until）：登录/扫码等强人工环节走 wait_event(5ms 唤醒)+gate_state(<2ms 内核探测) 本地守候，
      // 面板预览进入静默（画面静止、检测不停）；闸门解除立即在新主窗口核对目标，命中即返回
      // 纯模型模式下不启用本地词表闸门快路径——是否守候人工环节由模型自主决策（对齐 freefall/Skydive）
      const gate = isCuFreeMode() ? '' : detectStrongHumanGate(gateText)
      if (gate) {
        waitEmit(`检测到需人工处理（${gate}）· 请在电脑上完成，好了会自动继续…`, true)
        const gateDeadline = Date.now() + 600_000
        const gateHwnd = Number(args.hwnd || lastTreeHwnd || 0)
        let gateCleared = false
        let gateHit = ''
        let mainHwnd = 0
        let lastHeavyProbe = 0
        let lastEventTs = Date.now()
        cuGateQuietEnter()
        try {
          while (Date.now() < gateDeadline) {
            if (getCuPerception().status().takeover) return takeoverPause()
            if (computerUseStatus().aborted_until > Date.now()) break
            const ev = await cuDaemonCall({ action: 'wait_event', since_ts: lastEventTs, timeout_ms: 300 }).catch(() => null)
            if (ev?.interrupted === 'human_takeover') return takeoverPause()
            if (ev?.ts) lastEventTs = Number(ev.ts)
            // Win32 内核窗口状态：登录小窗关闭或同进程出现主大窗即确认（<2ms，不卡 UIA）
            const gs = await cuDaemonCall({ action: 'gate_state', ...(gateHwnd ? { hwnd: gateHwnd } : {}), ...(args.match ? { match: String(args.match) } : {}) }).catch(() => null)
            if (gs?.state === 'gate_closed' || gs?.state === 'main_window') { gateCleared = true; mainHwnd = Number(gs.hwnd) || 0; break }
            if (ev?.fired || Date.now() - lastHeavyProbe >= 1200) {
              lastHeavyProbe = Date.now()
              const p2 = await probeLocalUiText({ match: args.match, hwnd: gateHwnd || undefined })
              const text2 = `${p2.window}\n${p2.uiaText}`
              const hit2 = compactTarget ? text2.replace(/\s+/g, '').includes(compactTarget) : false
              if (p2.windowGone || hit2 || !detectStrongHumanGate(text2)) {
                gateCleared = true
                mainHwnd = Number(p2.hwnd) || 0
                gateHit = hit2 ? `控件树命中「${targetText}」` : ''
                break
              }
            }
            waitEmit(`等待人工处理（${gate}）· ${Math.round((Date.now() - t0) / 1000)}s，完成后自动继续…`)
          }
        } finally { cuGateQuietExit() }
        if (gateHit) {
          await resumeAfterHumanGate()
          return { ok: true, met: true, summary: `已等到目标（${Date.now() - t0}ms）`, for_model: `【等待完成】人工处理已完成，${gateHit}，本地守候耗时 ${Date.now() - t0}ms，可继续后续步骤。`, elapsed_ms: Date.now() - t0 }
        }
        if (gateCleared) {
          await resumeAfterHumanGate()
          waitEmit('人工处理已完成 · 正在核对登录后界面…', true)
          if (mainHwnd) lastTreeHwnd = mainHwnd
          // 新主窗口短二次守候（事件驱动）：目标（如聊天列表文字）随主窗口出现，命中即返回
          const subDeadline = Date.now() + Math.min(10_000, Math.max(1500, deadline - Date.now()))
          let lastSubTs = Date.now()
          while (Date.now() < subDeadline) {
            if (getCuPerception().status().takeover) return takeoverPause()
            const p3 = await probeLocalUiText({ match: args.match, hwnd: mainHwnd || undefined })
            const text3 = `${p3.window}\n${p3.uiaText}`
            const hit3 = compactTarget ? text3.replace(/\s+/g, '').includes(compactTarget) : false
            if (hit3) {
              return { ok: true, met: true, summary: `已等到目标（${Date.now() - t0}ms）`, for_model: `【等待完成】人工处理已完成，新窗口控件树命中「${targetText}」，本地守候耗时 ${Date.now() - t0}ms，可继续后续步骤。`, elapsed_ms: Date.now() - t0 }
            }
            if (!targetText) {
              const wins = await cuDaemonCall({ action: 'windows', match: winMatch }).catch(() => null)
              if (wins?.ok && Number(wins.count ?? 0) > 0) {
                return { ok: true, met: true, summary: `已等到目标（${Date.now() - t0}ms）`, for_model: `【等待完成】人工处理已完成，窗口「${winMatch}」已出现，本地守候耗时 ${Date.now() - t0}ms，可继续后续步骤。`, elapsed_ms: Date.now() - t0 }
              }
            }
            const ev2 = await cuDaemonCall({ action: 'wait_event', since_ts: lastSubTs, timeout_ms: 300 }).catch(() => null)
            if (ev2?.interrupted === 'human_takeover') return takeoverPause()
            if (ev2?.ts) lastSubTs = Number(ev2.ts)
          }
          // 二次守候未命中：附登录后最新画面交还模型，明确告知闸门已解除、勿重复等待
          const fr = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 72, model_only: true, ...(mainHwnd ? { hwnd: mainHwnd } : {}) }).catch(() => null)
          const img = frameFromShot(fr)
          if (mainHwnd) lastTreeHwnd = mainHwnd
          return {
            ok: false, met: false,
            summary: `人工闸门已解除，但未找到「${targetText || winMatch}」`,
            for_model: `【人工闸门已解除】登录/验证已完成${mainHwnd ? `并切换到新窗口(hwnd=${mainHwnd})` : ''}，但短暂守候内未在界面文字中找到「${targetText || winMatch}」。请勿重复调用 wait_for 空等，请直接根据最新画面继续原任务（先用 tree 或截图确认目标位置）。`,
            ...(img ? { model_images: [img], images: [img.url] } : {}),
            elapsed_ms: Date.now() - t0,
          }
        }
        // 闸门未解除（接管/中止）：落到大循环后随 deadline 超时返回
      }
      waitEmit(`等待「${targetText || winMatch}」…`)
      // 每轮只阻塞一次 watch（内部 35ms 脏矩形轮询 + 接管钩子检查），不再串行叠加 wait_event 300ms + watch 300ms；
      // 画面变化立即重读控件表，同时每 ~900ms 兜底重读一次防像素阈值漏检文字变化
      const waitMs = Math.min(300, Math.max(40, deadline - Date.now()))
      const w = await cuDaemonCall({ action: 'watch', timeout_ms: waitMs, modelw: 960, modelq: 55 }).catch(() => null)
      if (w?.interrupted === 'human_takeover') {
        return { ok: false, interrupted: 'human_takeover', takeover_kind: w.takeover_kind || '', summary: '已暂停：用户接管了电脑', for_model: '等待期间检测到用户手动操作电脑，已暂停，请等待用户确认。', elapsed_ms: Date.now() - t0 }
      }
      if (w?.changed || w === null || Date.now() - lastProbeAt > 900) {
        if (!probedOnce || Date.now() - lastProbeAt > 900) lastProbeAt = Date.now()
        probedOnce = false
      }
    }
    return { ok: false, met: false, summary: `等待超时（${Math.round(timeoutMs / 1000)}s）`, for_model: `wait_for 在 ${Math.round(timeoutMs / 1000)}s 内未等到「${targetText || winMatch}」。${args.__inBatch ? '本批后续步骤已停止未执行，最新画面会附在本批结果里，请直接看新截图判断当前状态。' : '请勿盲目继续后续点击，先 tree 或 screenshot 查看当前界面。'}`, elapsed_ms: Date.now() - t0 }
    } finally { quietExit?.() }
  }

  const psAction = action === 'screenshot' ? 'screen' : action
  // 只给明确的控件编号（#N / eN）补最近控件表上下文；文字 target 或纯坐标绝不绑陈旧 lastTreeHwnd
  if (args.target && !args.hwnd && /^(?:#|[eE])\d+$/.test(String(args.target)) && lastTreeHwnd) {
    const snap = getCuElementTableSnapshot(lastTreeHwnd)
    args = { ...args, hwnd: lastTreeHwnd, ...(args.table_id || !snap.tableId ? {} : { table_id: snap.tableId }) }
  } else if (args.target && /^#?\d+$/.test(String(args.target)) && args.hwnd) {
    const snap = getCuElementTableSnapshot(Number(args.hwnd))
    if (!args.table_id && snap.tableId) args = { ...args, table_id: snap.tableId }
  }
  // click(target="按钮文字") 一步直达：先在本地控件树里按语义优先级找（按钮/链接优先于静态文本），找不到则用视觉模型定位（零 OCR）
  if (action === 'click' && typeof args.target === 'string' && args.target.trim() && !/^(?:#|[es])\d+$/i.test(args.target.trim()) && args.x === undefined && args.y === undefined) {
    const query = args.target.trim()
    const hwnd = Number(args.hwnd) || 0
    try {
      // 已知自绘窗口（本窗口上次非超时 UIA 有效控件 <3）直接跳过 UIA 探测，不再每次白等 200~650ms；其余窗口跑 650ms 有界 UIA
      let uiaHwnd = hwnd
      if (!uiaHwnd && isCuFreeMode()) {
        const fg = await cuDaemonCall({ action: 'fg_info' }).catch(() => null)
        uiaHwnd = Number(fg?.hwnd) || 0
      }
      const skipUia = isCuFreeMode() && uiaHwnd > 0 && isKnownSelfDrawn(uiaHwnd)
      const tr = skipUia
        ? null
        : await cuDaemonCall({
            action: 'tree', ...(isCuFreeMode() ? { uia_timeout_ms: 650 } : {}),
            ...(hwnd ? { hwnd } : args.match ? { match: String(args.match) } : uiaHwnd ? { hwnd: uiaHwnd } : { scope: 'window' }),
          }).catch(() => null)
      if (tr?.hwnd) lastTreeHwnd = Number(tr.hwnd) || lastTreeHwnd
      const items = Array.isArray(tr?.items) ? tr.items : []
      const hit = selectCuTargetItem(items, query)
      if (tr?.hwnd && !tr.uia_slow) { lastTreeHwnd = Number(tr.hwnd) || lastTreeHwnd; syncCuElementTable(lastTreeHwnd, String(tr.table_id || ''), items) }
      if (hit) {
        const canInvoke = Array.isArray(hit.patterns) && hit.patterns.includes('invoke') && /Button|Hyperlink|TabItem|MenuItem|CheckBox|RadioButton|Edit|ComboBox|ListItem/i.test(String(hit.type))
        if (canInvoke) {
          args = { ...args, target: String(hit.id), relative: false, __targetText: query, hwnd: Number(tr.hwnd || hwnd) || undefined, ...(tr.table_id ? { table_id: String(tr.table_id) } : {}) }
        } else if (Number.isFinite(Number(hit.cx)) && Number.isFinite(Number(hit.cy))) {
          // 纯文本/自绘项直接点 UIA 矩形物理中心：跳过 Resolve-Element 二次重读
          args = { ...args, x: Math.round(Number(hit.cx)), y: Math.round(Number(hit.cy)), target: undefined, relative: false, __targetText: query, hwnd: Number(tr.hwnd || hwnd) || undefined }
        } else {
          args = { ...args, target: String(hit.id), hwnd: Number(tr.hwnd || hwnd) || undefined, ...(tr.table_id ? { table_id: String(tr.table_id) } : {}) }
        }
      } else if (cfgStore) {
        // UIA 未命中/超时 → 原生高分辨率 model_only JPEG 视觉粗定位；仅粗定位找不到才追加一次放大精定位
        const shot = await cuDaemonCall({ action: 'screen', modelw: CU_LOCATOR_MAXW, modelq: 80, model_only: true, ...(tr?.hwnd || hwnd ? { hwnd: Number(tr?.hwnd || hwnd) } : {}) })
        if (shot?.ok) {
          const vImg = frameFromShot(shot)
          if (vImg) {
            const boxes = Array.isArray(shot.annotated) ? shot.annotated : []
            const wantPrecise = args.precise === true
            let loc = await locateElementByVision(cfgStore, {
              imageDataUrl: vImg.url, width: Number(shot.model_width) || Number(shot.width), height: Number(shot.model_height) || Number(shot.height),
              query, precise: wantPrecise, boxes: boxes.map((b: any) => ({ id: String(b.id || ''), name: String(b.name || ''), type: String(b.type || '') })),
            })
            if (!loc.found && !wantPrecise) {
              loc = await locateElementByVision(cfgStore, {
                imageDataUrl: vImg.url, width: Number(shot.model_width) || Number(shot.width), height: Number(shot.model_height) || Number(shot.height),
                query, precise: true, boxes: boxes.map((b: any) => ({ id: String(b.id || ''), name: String(b.name || ''), type: String(b.type || '') })),
              }).catch(() => loc)
            }
            if (loc.found) {
              const box = loc.boxId ? boxes.find((b: any) => String(b.id).toLowerCase() === String(loc.boxId).toLowerCase()) : null
              const mw = Number(shot.model_width) || Number(shot.width), mh = Number(shot.model_height) || Number(shot.height)
              const sx = mw ? (Number(shot.width) || mw) / mw : 1, sy = mh ? (Number(shot.height) || mh) / mh : 1
              const fx = box ? Math.round(Number(box.x) + Number(box.w) / 2) : Number(shot.origin_x || 0) + Math.round(Number(loc.rel_x) * sx)
              const fy = box ? Math.round(Number(box.y) + Number(box.h) / 2) : Number(shot.origin_y || 0) + Math.round(Number(loc.rel_y) * sy)
              const clickHwnd = Number(args.hwnd || shot.hwnd || tr?.hwnd || 0) || 0
              args = { ...args, x: fx, y: fy, target: undefined, relative: false, __targetText: query, ...(clickHwnd ? { hwnd: clickHwnd } : {}) }
            } else {
              return { ok: false, summary: `未找到「${query}」`, for_model: `视觉定位未找到文字完全匹配的「${query}」（未执行点击，避免误点相邻标签）。请查看附图确认标签文字或换用更准确的描述。${vImg.coord || ''}`, model_images: [vImg], images: [vImg.url], elapsed_ms: Date.now() - t0 }
            }
          }
        }
      }
    } catch { /* 自动解析失败则交回 daemon 原有 target 解析 */ }
  }
  // 通用应用清单：apps 列出本机已安装软件；launch/focus_app 先查清单匹配真实路径，换台机器/装非系统盘也能找到
  if (action === 'apps') {
    const apps = await getAppRegistry(cuDaemonCall, { dataDir: optsDataDir, refresh: args.refresh === true })
    const matched = args.query ? searchApps(apps, String(args.query), 10) : apps.slice(0, 50).map((a) => ({ ...a, score: 1 }))
    return {
      ok: true, summary: `本机应用清单（${apps.length} 个）`,
      for_model: `本机共发现 ${apps.length} 个应用。${args.query ? `与「${args.query}」匹配的：` : '前 50 个：'}\n${matched.map((a) => `- ${a.name} → ${a.exe || a.target}`).join('\n') || '无匹配'}`,
      label: '桌面 › 应用清单',
    }
  }
  if ((action === 'launch' || action === 'focus_app') && (args.target || args.match)) {
    const q = String(args.target || args.match)
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(q) && !/\.(exe|bat|cmd|lnk)\b/i.test(q)) {
      try {
        const apps = await getAppRegistry(cuDaemonCall, { dataDir: optsDataDir })
        const best = searchApps(apps, q, 1)[0]
        if (best && best.score >= 80) {
          args = { ...args, target: best.exe || best.target, match: args.match || best.name, __matchedApp: best.name }
        } else {
          // 没有精确/高置信匹配时绝不静默挑一个弱包含候选（「QQ」→「QQ邮箱」）：列出候选让模型确认
          const ambiguous = findAmbiguousApps(apps, q)
          if (ambiguous.length) {
            return {
              ok: false, ambiguous: true, summary: `应用名「${q}」无法确定`,
              for_model: `本机没有与「${q}」精确匹配的应用，以下名称包含该词但可能是别的软件：\n${ambiguous.map((a, i) => `${i + 1}. ${a.name}${a.exe ? `（${a.exe}）` : ''}`).join('\n')}\n请按用户意图选择：如果用户要的不是这些，先询问用户；确认后用候选的完整名称重试 focus_app(target="完整名称")，不要凭猜测操作已打开的窗口。`,
            }
          }
          // 应用名弱匹配且非歧义时，若模型传的是「已打开窗口的标题」且唯一匹配 → 直接聚焦该窗口（免 2.7s 失败 + 一轮重试）
          if (!args.hwnd && q.trim().length >= 4) {
            const wins = await cuDaemonCall({ action: 'windows', match: q.trim() }).catch(() => null)
            const uniqueWin = pickUniqueFocusWindow(Array.isArray(wins?.windows) ? wins.windows : [])
            if (uniqueWin) {
              const targetHwnd = Number(uniqueWin.hwnd) || 0
              const fw = await cuDaemonCall({ action: 'window', op: 'focus', hwnd: targetHwnd }).catch(() => null)
              if (fw && fw.ok !== false) {
                await new Promise((r) => setTimeout(r, 150))
                const shot = await cuDaemonCall({ action: 'screen', hwnd: targetHwnd, modelw: 1280, modelq: 68, model_only: true }).catch(() => null)
                const f = shot?.ok ? frameFromShot(shot) : null
                const wTitle = String(uniqueWin.title || '')
                if (targetHwnd) lastModelShotHwnd = targetHwnd
                return {
                  ok: true,
                  summary: `已按窗口标题聚焦「${wTitle.slice(0, 40)}」`,
                  window_line: `「${wTitle}」`,
                  after_fg_hwnd: Number(fw.hwnd) || targetHwnd, after_fg_title: wTitle, fg_changed: true,
                  hwnd: targetHwnd, items: [], table_id: '',
                  for_model: `输入的「${q}」不是软件程序名，但匹配到唯一已打开窗口「${wTitle.slice(0, 40)}」，已直接聚焦复用该窗口（未新开进程）。${f ? `最新窗口画面已附（${f.coord || '按附图坐标估并传 relative=true'}），直接看图操作，无需再调 screenshot 或 focus_app。` : '请基于当前窗口继续。'}`,
                  label: '桌面 › 聚焦窗口(标题匹配)',
                  ...(f ? { model_images: [f], images: [f.url] } : {}),
                  ...(shot ? { fence_frame: { hwnd: targetHwnd, x: Number(shot.origin_x) || 0, y: Number(shot.origin_y) || 0, w: Number(shot.width) || 0, h: Number(shot.height) || 0 } } : {}),
                  elapsed_ms: Date.now() - t0,
                }
              }
            }
          }
        }
      } catch { /* 清单不可用时回退 daemon 内部解析 */ }
    }
  }
  // 含 wait/wait_for/focus_app、文字 target 或 fallback 的批量走 Node 顺序编排：
  // daemon 原生 batch 的 Resolve-Element 只查本地缓存控件表，在未先跑 tree 时会「前 2 步已执行、第 3 步文字按钮必败」。
  if (action === 'batch' && Array.isArray(args.steps) && (isCuFreeMode() || cuBatchNeedsNodeExecution(args.steps))) {
    return executeCuBatchSteps(args.steps, { convId, dataDir: optsDataDir, cfgStore, logUsage, t0, skipFilmstrip: args.__fastSeg === true, skipEndShot: args.__fastSeg === true, ...(args.hwnd ? { hwnd: Number(args.hwnd) } : {}), baselineHwnd: Number(args.baseline_hwnd) || Number(lastModelShotHwnd) || undefined })
  }
  if (action === 'wechat_send') {
    const m = String(args.match || '').trim()
    // 多消息（messages 数组，如文字+笑脸）统一转成一个列表：去重键用全部内容，daemon 仍以首条作为 text 触发流程
    const msgList0 = wechatMessageList(args)
    const t = msgList0.join('\n')
    if (msgList0.length) args = { ...args, text: msgList0[0], messages: msgList0 }
    if (!args.allow_duplicate && _wechatDedupForTest(convId, m, t)) {
      return {
        ok: true, duplicate_blocked: true,
        summary: '已拦截重复发送（30秒内相同内容）',
        for_model: `已拦截：30 秒内刚给「${m}」提交过完全相同的内容，为防止重复发消息不再重发。请直接查看当前画面确认并汇报完成；只有用户明确要求「再发一遍」时才可传 allow_duplicate=true。`,
        label: '桌面 › 微信发消息',
      }
    }
  }
  // 写操作默认开启「边做边看」：执行完在 daemon 内等画面稳定并回传最新帧，省一轮 screenshot 往返
  const WRITE_OBSERVE = new Set(['click', 'type', 'human_type', 'key', 'scroll', 'drag', 'launch', 'focus_app', 'activate', 'window', 'snap', 'tile', 'uia', 'batch'])
  if (action === 'focus_app' && isCuFreeMode() && args.skip_tree === undefined) args = { ...args, skip_tree: true }
  if (WRITE_OBSERVE.has(action) && args.observe === undefined) {
    args = isCuFreeMode()
      ? { ...args, observe: true, observe_budget_ms: 380, observe_stable_ms: 70, observe_quiet_ms: 90 }
      : { ...args, observe: true }
  }
  let j: any = {}
  let usedFallback = false
  try {
    j = await cuDaemonCall(buildDaemonPayload(psAction, args))
  } catch (e: any) {
    const daemonErr = String(e?.message || 'daemon 异常').slice(0, 160)
    // 写操作/视觉点击绝不因 daemon 超时自动重放——原请求可能已执行，重放会双击/重发消息/重复输入！
    // 只对纯只读无状态探测（ping/displays/windows）走异步独立进程兜底。
    if (['ping', 'displays', 'windows'].includes(action)) {
      usedFallback = true
      const r = await cuSingleCallAsync(psAction, args)
      j = r.j
      if (r.err || (r.status !== 0 && !j?.error) || (!j && r.status !== 0)) {
        const msg = j?.error || r.stderr || r.err || ('退出码 ' + r.status)
        return { ok: false, summary: `桌面探测失败（${action}）`, for_model: `桌面探测失败：${msg}（daemon：${daemonErr}）。请稍后重试。` }
      }
    } else {
      return {
        ok: false,
        summary: `桌面操作未确认完成（${CU_ACTION_CN[action] || action}）`,
        for_model: `桌面守护进程未在限时内返回结果（${daemonErr}），已中止本次操作且未自动重放（防止重复点击/重复发送）。请先用 tree 或 screenshot 查看最新界面状态，确认未生效后再决定是否重做。`,
      }
    }
  }
  const ms = Date.now() - t0
  if (j?.interrupted === 'human_takeover') {
    const frame = j.model_b64
      ? { url: 'data:image/jpeg;base64,' + String(j.model_b64), path: String(j.model_path || '') }
      : readFrameImage(j.model_path || (j.paused_after_action ? j.observe_path : j.path))
    const images = frame ? [frame.url] : []
    if (j.paused_after_action) {
      return {
        ok: true, interrupted: 'human_takeover', takeover_kind: j.takeover_kind || '', paused_after_action: true,
        summary: `${CU_ACTION_CN[action] || action}已完成 · 随后检测到人工接管`,
        for_model: `${CU_ACTION_CN[action] || action}已执行完成，但在观察画面稳定时检测到你手动操作了电脑（${j.takeover_kind || 'input'}），后续控制已自动暂停。${frame ? '已附上最新屏幕画面。' : ''}请先向用户说明已暂停，待用户确认后再继续下一步。`,
        label: '桌面 › 人工接管暂停',
        model_images: frame ? [frame] : [],
        images,
        elapsed_ms: ms,
      }
    }
    return {
      ok: false, interrupted: 'human_takeover', takeover_kind: j.takeover_kind || '',
      summary: '已暂停：用户接管了电脑',
      for_model: `检测到用户手动操作了电脑（${j.takeover_kind || 'input'}），本次操作已立即中断，后续步骤未执行。${frame ? '已附上接管瞬间的最新屏幕画面。' : ''}请勿立即重试或抢占键鼠；请先向用户说明已暂停，并询问是否继续。`,
      label: '桌面 › 人工接管暂停',
      model_images: frame ? [frame] : [],
      images,
      elapsed_ms: ms,
    }
  }
  // 纯视觉自绘聊天链路（微信等无 UIA 的聊天软件）：统一走通用视觉发送状态机 executeVisualChatSend
  if (j?.ok === false && j?.need_vision === true && action === 'wechat_send') {
    if (!cfgStore) {
      return { ok: false, summary: '视觉定位不可用', for_model: '微信主窗口为自绘界面，需要视觉模型定位搜索框，但缺少配置上下文。', elapsed_ms: ms }
    }
    const msgList = wechatMessageList(args)
    if (!msgList.length) {
      return { ok: false, summary: '缺少消息内容', for_model: 'wechat_send 需要 text 或 messages（消息内容）。', elapsed_ms: ms }
    }
    return executeVisualChatSend({
      appName: '微信', hwnd: Number(j.hwnd) || 0, match: String(args.match || '').trim(), messages: msgList,
      rect: { ox: Number(j.origin_x) || 0, oy: Number(j.origin_y) || 0, w: Number(j.width) || 0, h: Number(j.height) || 0 },
      convId, dataDir: optsDataDir, cfgStore, logUsage, t0,
    })
  }
  if (j?.ok === false) {
    let staleNote = ''
    // Freefall stale_target：缓存控件已失效时自动重读一次控件表，模型下一轮直接选新编号，无需再单独调 tree
    if (j?.stale_target === true) {
      const tr = await cuDaemonCall({ action: 'tree', ...(args.hwnd || lastTreeHwnd ? { hwnd: Number(args.hwnd) || lastTreeHwnd } : {}) }).catch(() => null)
      if (tr?.ok && Array.isArray(tr.items) && tr.items.length) {
        lastTreeHwnd = Number(tr.hwnd) || lastTreeHwnd
        const tbl = syncCuElementTable(lastTreeHwnd, String(tr.table_id || ''), tr.items)
        staleNote = `\n【控件表已自动刷新】当前最新可交互元素（table=${tbl.tableId}）：\n${tbl.lines}\n请从上述列表重新选择目标编号执行。`
      }
    }
    let failFrame: ModelFrameRef | null = j.model_path || j.path ? readFrameImage(j.model_path || j.path) : null
    if (!failFrame && (isComputerUseDangerous(args, optsDataDir) || action === 'batch' || action === 'click' || action === 'type' || action === 'key')) {
      const shot = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 68, model_only: true, ...(args.hwnd ? { hwnd: Number(args.hwnd) } : {}) }).catch(() => null)
      failFrame = shot?.ok ? frameFromShot(shot) : null
    }
    let partialNote = ''
    if (action === 'batch' && Array.isArray(j.results) && j.results.length) {
      const brief = j.results.map((r: any) => `${r.step}.${r.action}:${r.ok ? 'ok' : 'fail'}`).join(' → ')
      partialNote = `\n【部分步骤已执行，严禁整批重做】步骤结果：${brief}。已成功的输入/点击已经完成，禁止从头再跑一遍 batch；请直接看当前画面只补失败及后续未完成步骤。`
    }
    const focusHint = action === 'focus_app'
      ? ` 提示：focus_app 的 target 应填软件程序名（如「记事本」「Chrome」「微信」），不要填文档名/网页标题等窗口标题。如果你刚传的是窗口标题，请改用 window(op="focus", match="窗口标题关键词") 或 activate(match="...") 激活已打开的窗口，不要重复调用 focus_app；不确定本机软件名时先调 apps() 查看清单。`
      : ''
    return {
      ok: false, summary: `桌面操作失败（${CU_ACTION_CN[action] || action}）`,
      for_model: `桌面操作失败：${j.error || '未知错误'}。如实评估已发生的界面变化，不要假装成功，也不要盲目重复同一参数。${focusHint}${partialNote}${failFrame ? `最新画面已附，直接据此分析并补齐，无需再单独调 screenshot。${failFrame.coord || ''}` : ''}${staleNote}`,
      model_images: failFrame ? [failFrame] : [], images: failFrame ? [failFrame.url] : [],
    }
  }
  if (action === 'tree' && j.hwnd) lastTreeHwnd = Number(j.hwnd) || 0

  if (action === 'screenshot') {
    const imgPath = String(j.path || '')
    if (!imgPath || !existsSync(imgPath)) {
      return { ok: false, summary: '截图未生成', for_model: '截图文件未生成，请重试。' }
    }
    ;(args as any).__cursor = { x: j.cursor_x ?? 0, y: j.cursor_y ?? 0 }
    const raw = readFileSync(imgPath)
    // 指纹由 PowerShell 侧对原始画面做 40×30 缩略图（画光标/标注前），不受光标位置影响
    const fp = String(j.fp || '')
    const fpData = j.fpdata ? Buffer.from(String(j.fpdata), 'base64') : null
    // 增量截图：compare=true 且缩略图差异 < 3% → 视为画面未变，不回传大图，省视觉 token
    const unchanged = args.compare === true && fpData && lastFpData && fpDiffRatio(fpData, lastFpData) < 0.03
    if (unchanged) {
      return {
        ok: true, summary: '画面未变化（增量截图，未重传图片）',
        for_model: '本次截图与上一次几乎相同（画面未发生实质变化），故未重复附上图片。请基于上一张截图继续判断或操作；若确需重新看图，去掉 compare 参数再截。',
        label: '桌面 › 截图（增量·未变）',
        elapsed_ms: ms,
      }
    }
    if (fp) lastScreenFingerprint = fp
    if (fpData) lastFpData = fpData
    const modelFrame = j.model_path ? readFrameImage(j.model_path) : null
    const dataUrl = modelFrame ? modelFrame.url : encodeDataUrl(raw, 'image/png')
    const curShotPath = modelFrame ? modelFrame.path : imgPath
    // 截图是模型主动观察：给足 2 张历史变化帧，帮助判断刚发生的跳转/动画
    pushCuTimeline(curShotPath, dataUrl, String(fp || ''))
    const tlShot = timelineExtras(String(fp || ''), curShotPath, 2)
    let extra = ''
    if (Array.isArray(j.annotated) && j.annotated.length) {
      extra = ` 已标注 ${j.annotated.length} 个可交互控件：${j.annotated.map((e: any) => `${e.id}=${e.type}:${e.name || e.aid}`).join('，')}。可直接用 click target=编号 精准点击。`
    }
    const isCrop = !!(args.match || args.hwnd)
    const cropNote = isCrop ? '这是指定窗口的局部截图。' : '默认截取前台窗口区域（传 scope="full" 可截整个虚拟桌面）。'
    const mw = Number(j.model_width) || Number(j.width) || 0
    const mh = Number(j.model_height) || Number(j.height) || 0
    const coord = frameCoordNote(j)
    const curImg: ModelFrameRef = { url: dataUrl, path: curShotPath, coord }
    const historyImgs = tlShot.images.map((f) => ({ ...f, coord: '历史变化帧（仅供看变化过程，勿按它估坐标；坐标一律以最后一张当前帧为准）。' }))
    lastModelShotHwnd = Number(j.hwnd) || 0
    return {
      ok: true, summary: `已截图（附图 ${mw}×${mh}）`,
      fence_frame: { hwnd: Number(j.hwnd) || 0, x: Number(j.origin_x) || 0, y: Number(j.origin_y) || 0, w: Number(j.width) || 0, h: Number(j.height) || 0 },
      for_model: `已截取屏幕区域（物理像素 ${j.width}×${j.height}，模型附图为 ${mw}×${mh}）。${cropNote}${coord}图片已附加，请直接看图判断下一步：大而清晰的按钮/列表项直接按本图坐标 click(relative=true) 最快，文字小密相邻才用 click(target="文字")，无文字小图标用 vision_click，勿反复截图。${extra}${tlShot.note}`,
      label: '桌面 › 截图',
      model_images: historyImgs.length ? [...historyImgs, curImg] : [curImg],
      images: [dataUrl],
      elapsed_ms: ms,
    }
  }
  if (action === 'tree') {
    if (j.uia_slow === true) {
      const wh = Number(j.hwnd || args.hwnd || 0)
      return {
        ok: true, uia_slow: true, uia_useful: 0, self_drawn: false, hwnd: wh, items: [], table_id: '',
        summary: `控件树读取超时（${wh}，UIA 已隔离重建）`,
        for_model: `目标窗口 (hwnd=${wh}) 本次 UIA 遍历超时（隔离工作线程已自动回收/重建，不影响后续动作）。窗口界面状态未知，本次结果**不能代表自绘界面**：可重试一次 tree，或直接看屏幕画面用 vision_click。`,
        label: '桌面 › 控件树',
        elapsed_ms: ms,
      }
    }
    if (j.mode === 'window') {
      const items = Array.isArray(j.items) ? j.items : []
      if (j.hwnd) lastTreeHwnd = Number(j.hwnd) || lastTreeHwnd
      const tbl = syncCuElementTable(lastTreeHwnd, String(j.table_id || ''), items)
      const usefulCount = tbl.count
      let autoSom = '\n优先用 batch + uia(target="#编号", op="invoke"/"set_value") 后台直控（不抢鼠标/不动剪贴板），或 click/type(target="#编号") 一步完成。'
      let somImgs: Array<{ url: string; path: string }> = []
      let somUrls: string[] = []
      if (usefulCount < 3 && j.hwnd && !args.skip_som) {
        const som = await captureSomFrame(j.hwnd)
        if (som) {
          autoSom = `\n${som.note}\n${som.lines}`
          somImgs = som.model_images
          somUrls = som.images
        }
      }
      const gateText = `${String(j.window || '')}\n${String(j.all_text || '')}`
      const gateHit = isCuFreeMode() ? '' : detectStrongHumanGate(gateText)
      const gateNote = gateHit ? humanGateNotice(gateHit) : ''
      return {
        ok: true, summary: `控件树（${j.window || j.hwnd} · ${usefulCount} 个可用控件）`,
        for_model: `窗口「${j.window}」(hwnd=${j.hwnd}) 内 ${j.count} 个 UIA 节点、其中可用标准控件 ${usefulCount} 个（表 ${tbl.tableId}）：\n${usefulCount >= 3 ? (tbl.lines || '（无标准可见控件）') : '（无可用标准交互控件——自绘/Chromium 渲染界面）'}${autoSom}${gateNote}`,
        label: '桌面 › 控件树', hwnd: Number(j.hwnd) || 0, uia_useful: usefulCount, self_drawn: usefulCount < 3,
        items, table_id: tbl.tableId, all_text: String(j.all_text || ''),
        model_images: somImgs,
        images: somUrls,
        elapsed_ms: ms,
      }
    }
    return {
      ok: true, summary: `控件树（${j.count} 项）`,
      for_model: `顶层控件结果：\n${JSON.stringify(j.items || []).slice(0, 6000)}`,
      label: '桌面 › 控件树',
      items: Array.isArray(j.items) ? j.items : [],
      elapsed_ms: ms,
    }
  }
  if (action === 'find_image') {
    const list = Array.isArray(j.matches) ? j.matches : []
    return {
      ok: true, summary: `模板匹配命中 ${list.length} 处（${j.ms}ms）`,
      for_model: `在屏幕中找到 ${list.length} 处匹配（${j.ms}ms）：\n${list.map((m: any) => `中心 (${m.cx}, ${m.cy})，左上角 (${m.x}, ${m.y})，尺寸 ${m.w}×${m.h}`).join('\n') || '未找到匹配图像，可调大 tolerance 或检查模板图。'}`,
      label: '桌面 › 图像匹配',
      elapsed_ms: ms,
    }
  }
  if (action === 'read_text') {
    return {
      ok: true, summary: `已读取控件内容（${j.length ?? 0} 字）`,
      for_model: `控件「${j.name || ''}」当前内容：\n${String(j.text || '').slice(0, 8000)}`,
      label: '桌面 › 读取内容',
      elapsed_ms: ms,
    }
  }
  if (action === 'wait_change') {
    return {
      ok: true, summary: j.changed ? `画面已变化（${j.waited_ms}ms）` : `等待超时（${j.waited_ms}ms 未变化）`,
      for_model: j.changed ? `检测到画面变化（变化率 ${Math.round((j.change_ratio || 0) * 100)}%，等待 ${j.waited_ms}ms），可以截图查看结果。` : `等待 ${j.waited_ms}ms 内画面未发生明显变化，请检查是否仍在加载或需要人工处理。`,
      label: '桌面 › 等待变化',
      elapsed_ms: ms,
    }
  }
  if (action === 'clipboard_image' && j.mode === 'save') {
    const imgPath = String(j.path || '')
    if (!imgPath || !existsSync(imgPath)) return { ok: false, summary: '剪贴板读图失败', for_model: '剪贴板图片未保存成功。' }
    const dataUrl = encodeDataUrl(readFileSync(imgPath), 'image/png')
    return {
      ok: true, summary: `已读取剪贴板图片（${j.width}×${j.height}）`,
      for_model: `已读取剪贴板中的图片（${j.width}×${j.height}），保存于 ${imgPath}。图片已附加，可直接查看。`,
      label: '桌面 › 剪贴板图片',
      model_images: [{ url: dataUrl, path: imgPath }],
      images: [dataUrl],
      elapsed_ms: ms,
    }
  }
  if (action === 'pick_color') {
    return {
      ok: true, summary: `取色 ${j.hex} @(${j.x},${j.y})`,
      for_model: `屏幕坐标 (${j.x}, ${j.y}) 的颜色为 ${j.hex}（RGB ${j.r}, ${j.g}, ${j.b}）。`,
      label: '桌面 › 屏幕取色',
      elapsed_ms: ms,
    }
  }
  if (action === 'window_health') {
    const list = Array.isArray(j.windows) ? j.windows : []
    const hung = list.filter((w: any) => w.hung)
    const lines = list.slice(0, 30).map((w: any) => `${w.hung ? '🔴 未响应' : '🟢 正常'} ${w.title} [${w.process} #${w.pid} ${w.mem_mb}MB]`)
    return {
      ok: true, summary: hung.length ? `发现 ${hung.length} 个未响应窗口` : `${list.length} 个窗口全部正常`,
      for_model: `窗口健康检查（${list.length} 个窗口，${hung.length} 个未响应）：\n${lines.join('\n') || '无可见窗口'}`,
      label: '桌面 › 卡死检测',
      elapsed_ms: ms,
    }
  }
  if (action === 'watch') {
    const img = j.changed ? readFrameImage(j.model_path || j.path) : null
    if (j.fpdata) { try { lastFpData = Buffer.from(String(j.fpdata), 'base64') } catch { /* ignore */ } }
    let tlNote = ''
    if (img) {
      pushCuTimeline(img.path, img.url, String(j.fpdata || ''))
      tlNote = timelineExtras(String(j.fpdata || ''), img.path, 2).note
    }
    return {
      ok: true,
      summary: j.settled ? (j.changed ? `画面已变化并稳定（${j.waited_ms}ms）` : `画面无变化（${j.waited_ms}ms）`) : `画面持续变化中（${j.waited_ms}ms 已达上限）`,
      for_model: `准实时感知完成：${j.reason}，耗时 ${j.waited_ms}ms，最大变化率 ${Math.round((j.change_ratio || 0) * 1000) / 10}%。${img ? '已附最新画面。' + frameCoordNote(j) : '画面无明显变化。'}${tlNote}`,
      label: '桌面 › 准实时感知',
      model_images: img ? [img] : [],
      images: img ? [img.url] : [],
      elapsed_ms: ms,
    }
  }
  if (action === 'batch') {
    const results = Array.isArray(j.results) ? j.results : []
    const brief = results.map((r: any) => {
      const fp = Number(r?.detail?.files_pasted) || 0
      return `${r.step}.${r.action}:${r.ok ? 'ok' : 'fail'}${fp > 0 ? `(${fp}文件已入剪贴板未核验)` : ''}`
    }).join(' → ')
    const fileTotal = results.reduce((sum: number, r: any) => sum + (Number(r?.detail?.files_pasted) || 0), 0)
    const obs = attachObservedFrame(j)
    const fileWarn = fileTotal > 0 ? `【注意】批内 ${fileTotal} 个文件仅表示已写入剪贴板并发出粘贴按键，不代表聊天窗口已收到文件；必须看画面确认消息区出现文件卡片气泡后才能汇报已发送！` : ''
    return {
      ok: j.ok !== false,
      summary: j.ok !== false ? `批量操作完成（${results.length}/${j.total}）` : `批量操作中断（${results.length}/${j.total}）`,
      window_line: formatWindowTruth(results[results.length - 1]?.detail || j).window_line,
      for_model: `批量操作${j.ok !== false ? '全部成功' : '部分失败'}：${brief}。${fileWarn}${j.ok !== false ? (obs.note || '可截图复核结果。') : '失败原因：' + JSON.stringify(results[results.length - 1] || {}).slice(0, 400)}${formatWindowTruth(results[results.length - 1]?.detail || j).note}`,
      label: '桌面 › 批量操作',
      model_images: obs.model_images,
      images: obs.images,
      elapsed_ms: ms,
    }
  }
  if (action === 'type' || action === 'key' || action === 'click' || action === 'scroll' || action === 'drag' || action === 'uia' || action === 'hold_key' || action === 'glide' || action === 'human_type') {
    const via = j.method === 'uia' ? '（UIA 直控）' : j.method === 'unicode' ? '（Unicode 直输）' : ''
    const obs = attachObservedFrame(j)
    const fp = Number(j.files_pasted) || 0
    const fileNote = fp > 0
      ? `【文件剪贴板动作，未核验发送】系统已将 ${fp} 个本机文件写入文件剪贴板（FileDrop）、向当前前台窗口发出 Ctrl+V 并等待应用读取后恢复原剪贴板。`
        + (j.observe && j.observe.changed === false
          ? `警告：按键后画面无变化，文件极可能未粘贴进应用（如输入框未聚焦或软件不支持文件粘贴），严禁声称已发送！`
          : `注意：这只说明按键已发出，不代表应用已接收或已发送文件。请查看当前最新画面：只有确认目标聊天消息区已出现文件卡片气泡才算真正发送成功；若文件还在输入框附件预览里，需再按回车/点发送并再次核对气泡。`)
      : ''
    return {
      ok: true,
      ...windowMetaOf(j),
      window_line: formatWindowTruth(j).window_line,
      enter_submitted: action === 'type' && j.enter ? true : undefined,
      files_pasted: fp > 0 ? fp : undefined,
      ...(j.observe && Number(j.observe_width) > 0 ? { fence_frame: { hwnd: Number(j.observe_hwnd || j.hwnd || args.hwnd) || 0, x: Number(j.observe_origin_x) || 0, y: Number(j.observe_origin_y) || 0, w: Number(j.observe_width) || 0, h: Number(j.observe_height) || 0 } } : {}),
      summary: fp > 0 ? `${CU_ACTION_CN[action]}已下发（${fp} 文件入剪贴板，未核验接收）` : (action === 'type' && j.enter ? '输入并已按回车提交' : `${CU_ACTION_CN[action]}完成${via}`),
      for_model: action === 'type' && j.enter
        ? `已输入 ${j.length ?? 0} 字并在同一次动作内按下了回车提交，文字已送出（请勿再单独发 key enter 重复提交）。${obs.note || ''}请结合随后画面确认气泡出现即可。${formatWindowTruth(j).note}`
        : `${fileNote}已执行${CU_ACTION_CN[action]}${via}${action === 'type' ? `（${j.length ?? 0} 字）` : ''}${j.name ? `，目标「${j.name}」` : ''}。${obs.note || (j.observe ? (j.observe.changed === true ? '画面已变化，请查看最新画面。' : '画面无明显变化。') : '已下发动作（本次未做画面变化比对），请查看随后附带的最新画面确认结果，不要仅凭动作完成就认定已命中。')}${formatWindowTruth(j).note}`,
      label: fp > 0 ? '桌面 › 文件粘贴(待核验)' : '桌面 › ' + CU_ACTION_CN[action],
      model_images: obs.model_images,
      images: obs.images,
      /** 写操作 observe 的画面是否变化（false=点了画面没动，多半点空；供 vision_click 自愈判断） */
      observe_changed: typeof j.observe?.changed === 'boolean' ? j.observe.changed : undefined,
      elapsed_ms: ms,
    }
  }
  if (action === 'clipboard') {
    if (j.mode === 'files') {
      return {
        ok: true, summary: `已将 ${j.count} 个文件写入剪贴板`,
        for_model: `已将 ${j.count} 个本机文件写入系统剪贴板文件列表（FileDrop）。接下来可在目标窗口用 key(keys="ctrl+v") 粘贴，或执行其它通用操作；未粘贴前不要声称文件已发送。`,
        label: '桌面 › 文件剪贴板', elapsed_ms: ms,
      }
    }
    const text = String(j.text ?? '')
    return {
      ok: true, summary: args.text ? '已写入剪贴板' : '已读取剪贴板',
      for_model: args.text ? '文字已写入剪贴板。' : `剪贴板内容：\n${text.slice(0, 6000)}`,
      label: '桌面 › 剪贴板',
      elapsed_ms: ms,
    }
  }
  if (action === 'windows') {
    const wins = Array.isArray(j.windows) ? j.windows.slice(0, 30) : []
    const brief = wins.map((w: any) => `${w.title} [${w.process || ''} #${w.hwnd}${w.focused ? ' 前台' : ''}]`).join('\n')
    return {
      ok: true, summary: `已列出 ${j.count ?? wins.length} 个窗口`,
      for_model: `当前可见窗口（${j.count ?? wins.length}）：\n${brief || '无'}`,
      label: '桌面 › 列窗口',
      elapsed_ms: ms,
    }
  }
  if (action === 'focus_app') {
    if (j.hwnd) lastTreeHwnd = Number(j.hwnd) || 0
    // 进程一致性核验：请求 QQ 却聚焦到别的进程（如浏览器里的 QQ邮箱）时明确警告，禁止模型将错就错继续操作
    let procWarn = ''
    try {
      const procName = String(j.proc_name || '').trim()
      const targetPath = String(args.target || '')
      const expected = /\.(exe)$/i.test(targetPath) ? (targetPath.split(/[\\/]/).pop() || '').replace(/\.exe$/i, '') : ''
      if (procName && expected && procName.toLowerCase() !== expected.toLowerCase()) {
        procWarn = `\n【注意】实际聚焦到的进程是「${procName}」，与请求的应用（${expected}）不一致，可能不是用户要打开的软件；请核对窗口标题与画面，若不符请换用精确应用名重试或询问用户，不要在该窗口继续操作。`
      }
    } catch { /* ignore */ }
    const winTitle = String(j.window_title || j.window || '')
    const displayApp = String(args.__matchedApp || j.app || args.target || '')
    if (j.tree_skipped) {
      let f = (j.observe_b64 || j.observe_path)
        ? frameFromShot({
            model_b64: j.observe_b64, model_path: j.observe_path,
            width: j.observe_width, height: j.observe_height,
            model_width: j.observe_model_width, model_height: j.observe_model_height,
            origin_x: j.observe_origin_x, origin_y: j.observe_origin_y,
          })
        : null
      if (!f) {
        const shot = await cuDaemonCall({ action: 'screen', ...(j.hwnd ? { hwnd: Number(j.hwnd) } : {}), modelw: 1280, modelq: 68, model_only: true }).catch(() => null)
        f = shot?.ok ? frameFromShot(shot) : null
      }
      const mImgs = f ? [f] : []
      return {
        ok: true,
        summary: `已聚焦「${displayApp}」${j.launched ? '（新启动）' : ''}`,
        for_model: `已聚焦应用「${displayApp}」${j.launched ? '（新启动）' : ''}，hwnd=${j.hwnd}，process=${j.proc_name || ''}${winTitle ? `，窗口标题「${winTitle}」` : ''}。${f ? '最新窗口画面已附在本条结果里，直接看图决定下一步，无需再调 screenshot。' : '未拿到画面，请调 screenshot 看当前窗口。'}${f?.coord || ''}${procWarn}
【点击精度】大而清晰的列表项/按钮直接按本图坐标 click(x,y,relative=true) 最快；文字小密相邻或坐标未命中再用 click(target="精确文字")，无文字小图标用 vision_click(query="外观+位置")。同一界面内已确定的多步动作可放进 batch 连跑；会打开新窗口/新界面的点击放最后一步或单独执行。`,
        label: '桌面 › 聚焦应用',
        ...windowMetaOf({ ...j, after_fg_hwnd: j.after_fg_hwnd || j.hwnd }),
        hwnd: Number(j.hwnd) || 0, items: [], table_id: '',
        model_images: mImgs, images: mImgs.map((x) => x.url), elapsed_ms: ms,
      }
    }
    const items = Array.isArray(j.items) ? j.items : []
    const isUiaSlow = j.uia_slow === true
    const tbl = isUiaSlow
      ? { tableId: '', sig: '', lines: '', count: 0, hwnd: lastTreeHwnd }
      : syncCuElementTable(lastTreeHwnd, String(j.table_id || ''), items)
    const usefulCount = tbl.count
    let autoSom = '\n优先用 batch + uia(target="#编号", op="invoke"/"set_value") 后台直控（不抢鼠标/不动剪贴板），或 click/type(target="#编号") 一步完成。'
    let somImgs: Array<{ url: string; path: string }> = []
    let somUrls: string[] = []
    if (isUiaSlow) {
      autoSom = '\n（本次控件树读取超时，窗口界面状态未知；可直接看最新屏幕画面用 vision_click，或稍后重试 tree，不要假定是自绘界面）'
    } else if (usefulCount < 3 && j.hwnd && !args.skip_som) {
      const som = await captureSomFrame(j.hwnd)
      if (som) {
        autoSom = `\n${som.note}\n${som.lines}`
        somImgs = som.model_images
        somUrls = som.images
      }
    }
    const itemNames = items.map((it: any) => String(it?.name || '')).join(' ')
    const gateHit = isCuFreeMode() ? '' : detectStrongHumanGate(`${String(j.window || '')} ${itemNames}`)
    const gateNote = gateHit ? humanGateNotice(gateHit) : ''
    return {
      ok: true,
      summary: `已聚焦「${displayApp}」${j.launched ? '（新启动）' : ''}`,
      for_model: `已聚焦应用「${displayApp}」${j.__matchedApp && displayApp !== j.app ? `（目标路径 ${j.app}）` : ''}，hwnd=${j.hwnd}，process=${j.proc_name || ''}${winTitle ? `，窗口标题「${winTitle}」` : ''}。窗口内 ${j.count ?? items.length} 个 UIA 节点、其中可用标准控件 ${usefulCount} 个（表 ${tbl.tableId}）：\n${isUiaSlow ? '（控件树超时）' : usefulCount >= 3 ? (tbl.lines || '（无标准可见控件）') : '（无可用标准交互控件——自绘/Chromium 渲染界面）'}${autoSom}${gateNote}${procWarn}`,
      label: '桌面 › 聚焦应用',
      ...windowMetaOf({ ...j, after_fg_hwnd: j.after_fg_hwnd || j.hwnd }),
      hwnd: Number(j.hwnd) || 0, uia_useful: usefulCount, self_drawn: !isUiaSlow && usefulCount < 3, uia_slow: isUiaSlow,
      items, table_id: String(j.table_id || tbl.tableId || ''),
      model_images: somImgs,
      images: somUrls,
      elapsed_ms: ms,
    }
  }
  if (action === 'wechat_send') {
    const list = wechatMessageList(args)
    _wechatDedupForTest(convId, String(args.match || ''), list.join('\n'), true)
    const img = readFrameImage(j.model_path || j.path)
    const desc = list.length > 1 ? `${list.length} 条消息（${list.map((x) => `「${x.slice(0, 24)}」`).join('、')}）` : `「${j.text ?? list[0] ?? ''}」`
    return {
      ok: true,
      verified: j.verified === true,
      messages: list,
      reply: j.verified ? `已在微信「${j.match}」会话中发送${desc}，并在聊天窗口核对到该消息。` : '',
      summary: j.verified ? `已给「${j.match}」发送消息` : `已给「${j.match}」提交消息（待看图确认）`,
      for_model: j.verified
        ? `已在微信中定位「${j.match}」并发送${desc}，已核对聊天窗口中出现该消息。任务已完成，请直接汇报，不要重复发送。${img ? '已附发送后的屏幕画面。' : ''}`
        : `已在微信「${j.match}」的会话中粘贴${desc}并按下回车提交，但未能复核确认该内容（**表情、图片或界面渲染延迟属正常情况**）。**严禁再次调用 wechat_send 重发同一条消息！** 请直接查看附图：若聊天区已有该内容（含表情）即视为已完成并汇报；仍不确定就询问用户，不要自动重发。`,
      label: '桌面 › 微信发消息',
      model_images: img ? [img] : [],
      images: img ? [img.url] : [],
      elapsed_ms: ms,
    }
  }
  if (action === 'launch') {
    const obs = attachObservedFrame(j)
    const focusedNote = j.focused === false ? '\n【注意】窗口未能置于前台（可能被宿主窗口或其他窗口抢占焦点），请先确认当前前台窗口后再操作，不要盲点坐标。' : ''
    return {
      ok: true,
      summary: `已启动/激活「${j.app || args.target || args.path || ''}」${j.already_running ? '（复用已运行实例）' : ''}${j.focused === false ? ' · 未取得前台焦点' : ''}`,
      for_model: `启动/激活应用结果：\n${JSON.stringify({ ...j, fpdata: undefined, observe_fpdata: undefined }).slice(0, 1500)}${focusedNote}${obs.note ? '\n' + obs.note : ''}`,
      label: '桌面 › 启动应用',
      model_images: obs.model_images,
      images: obs.images,
      elapsed_ms: ms,
    }
  }
  const obs = attachObservedFrame(j)
  const clean = { ...j }
  delete clean.fpdata
  delete clean.observe_fpdata
  const targetText = String((args as any).__targetText || '')
  const clickNote = targetText
    ? `\n【点击核对】已按文字定位并点击「${targetText}」，请核对最新画面中该目标是否已选中/生效（若点到相邻标签或画面没反应，换更准确的文字/外观描述重试，不要对同一区域连点试错）。`
    : ''
  return {
    ok: true, summary: `${CU_ACTION_CN[action] || action}完成${usedFallback ? '（兼容模式）' : ''}`,
    ...windowMetaOf(j),
    window_line: formatWindowTruth(j).window_line,
    for_model: isCuFreeMode()
      ? `${CU_ACTION_CN[action] || action}已下发。${obs.note || (j.observe?.changed === false ? '动作后画面无明显变化，请勿再盲点同一坐标，改用文字或视觉定位。' : '未做画面变化比对，请按最新画面判断。')}${clickNote}${formatWindowTruth(j).note}`
      : `${CU_ACTION_CN[action] || action}结果：\n${JSON.stringify(clean).slice(0, 6000)}${obs.note ? '\n' + obs.note : ''}${clickNote}${formatWindowTruth(j).note}`,
    label: '桌面 › ' + (CU_ACTION_CN[action] || action),
    model_images: obs.model_images,
    images: obs.images,
    elapsed_ms: ms,
  }
}

export function unwrapSingleStepBatch(args: Cfg): { args: Cfg; unwrapped: boolean } {
  const steps = Array.isArray(args?.steps) ? args.steps : null
  if (String(args?.action || '').toLowerCase() !== 'batch' || !steps || steps.length !== 1) return { args, unwrapped: false }
  const one = steps[0]
  if (!one || typeof one !== 'object' || Array.isArray(one)) return { args, unwrapped: false }
  const inner = String(one.action || '').trim().toLowerCase()
  if (!inner || inner === 'batch') return { args, unwrapped: false }
  const { steps: _dropSteps, ...restOuter } = args
  const merged: Cfg = { ...restOuter, ...one, action: inner }
  if (args.observe !== undefined && one.observe === undefined) merged.observe = args.observe
  return { args: merged, unwrapped: true }
}

export function cuBatchNeedsNodeExecution(steps: Array<Record<string, any>>): boolean {
  return steps.some((s) => {
    const a = String(s?.action || '').toLowerCase()
    if (['wait', 'wait_for', 'focus_app'].includes(a)) return true
    if (s?.fallback && typeof s.fallback === 'object') return true
    const t = typeof s?.target === 'string' ? s.target.trim() : ''
    return !!t && !/^(?:#|[es])\d+$/i.test(t) && !/^\d+$/.test(t)
  })
}

const CU_TARGET_ALIASES: Record<string, string[]> = {
  '0': ['零'], '1': ['一'], '2': ['二'], '3': ['三'], '4': ['四'], '5': ['五'], '6': ['六'], '7': ['七'], '8': ['八'], '9': ['九'],
  '零': ['0'], '一': ['1'], '二': ['2'], '三': ['3'], '四': ['4'], '五': ['5'], '六': ['6'], '七': ['7'], '八': ['8'], '九': ['9'],
  '+': ['加'], '加': ['+'], '-': ['减'], '减': ['-'], '×': ['乘以', 'x'], '*': ['乘以'], '乘以': ['×'], 'x': ['乘以'],
  '÷': ['除以'], '除以': ['÷'], '=': ['等于', '＝'], '＝': ['等于'], '等于': ['='],
  'c': ['清除'], '清除': ['c'], 'ce': ['清除条目'], '清除条目': ['ce'], 'backspace': ['⌫'],
}

/** focus_app 窗口标题兜底：只在满足尺寸/非最小化/非宿主应用要求且恰好唯一匹配时返回该窗口（多候选或空绝不猜） */
export function pickUniqueFocusWindow(wins: any[]): any | null {
  const list = (wins || []).filter((w) => w && w.title && !w.minimized && Number(w.w) >= 180 && Number(w.h) >= 120 && Number(w.hwnd) > 0 && !/^(AIVoice|SCODE)$/i.test(String(w.process || '')))
  return list.length === 1 ? list[0] : null
}

/** click(target=文字) 的纯函数目标挑选：原查询优先（单字符必须精确同名，防 '2' 误点含 2026 的标签）；
 *  原查询零命中时再试符号/中文数字等价别名精确匹配（兼容中文 UIA 按钮名「一」「加」与符号输入「1」「+」）。 */
export function selectCuTargetItem(items: any[], rawQuery: string): any {
  const norm = (s: string) => String(s || '').replace(/\s+/g, '').toLowerCase()
  const q = norm(rawQuery)
  if (!q) return null
  const rank = (t: string) => /Button|Hyperlink|TabItem|MenuItem|CheckBox|RadioButton|Edit|ComboBox|ListItem/i.test(t) ? 0 : 1
  const matchWith = (needle: string, exactOnly: boolean) => {
    const useful = items.filter((it) => {
      const n = norm(it?.name)
      if (!it?.name || !(exactOnly ? n === needle : n.includes(needle))) return false
      return exactOnly ? isUsefulCuItem(it) || (Number(it?.w) > 0 && Number(it?.w) < 600) : isUsefulCuItem(it)
    })
    const loose = useful.length ? useful : items.filter((it) => {
      const n = norm(it?.name)
      return !!it?.name && (exactOnly ? n === needle : n.includes(needle)) && !it.offscreen &&
        !/^(Document|Window)$/i.test(String(it.type || '')) &&
        Number(it.w) > 0 && Number(it.h) > 0 && (Number(it.w) * Number(it.h)) < 160000
    })
    return loose
      .sort((a, b) => (norm(a.name) === needle ? 0 : 1) - (norm(b.name) === needle ? 0 : 1) || rank(String(a.type)) - rank(String(b.type)) || (Number(a.w) * Number(a.h)) - (Number(b.w) * Number(b.h)))[0] || null
  }
  const direct = matchWith(q, q.length <= 1)
  if (direct) return direct
  for (const alias of CU_TARGET_ALIASES[q] || []) {
    const an = norm(alias)
    if (!an || an === q) continue
    const viaAlias = matchWith(an, true)
    if (viaAlias) return viaAlias
  }
  return null
}

export function windowMetaOf(j: Record<string, any>): { prev_fg_hwnd: number; after_fg_hwnd: number; fg_changed: boolean; after_is_dialog: boolean; after_fg_proc: string; after_fg_title: string; after_fg_pid: number } {
  return {
    prev_fg_hwnd: Number(j?.prev_fg_hwnd) || 0,
    after_fg_hwnd: Number(j?.after_fg_hwnd) || 0,
    fg_changed: j?.fg_changed === true,
    after_is_dialog: j?.after_is_dialog === true,
    after_fg_proc: String(j?.after_fg_proc || ''),
    after_fg_title: String(j?.after_fg_title || ''),
    after_fg_pid: Number(j?.after_fg_pid) || 0,
  }
}

/** 段内步骤可选 expect（纯函数核对）：expect 表示「执行后前台窗口标题应包含的关键词」。
 *  用 Win32 窗口标题核对（自绘窗口也可靠、零 UIA 延迟），只在该字段非空时启用。 */
export function checkCuStepExpect(expect: unknown, detail: Record<string, any>): { active: boolean; pass: boolean; keyword: string; actualTitle: string } {
  const keyword = String(expect ?? '').replace(/^["'「『\s]+|["'」』\s]+$/g, '').slice(0, 30).trim()
  if (!expect || !keyword) return { active: false, pass: true, keyword: '', actualTitle: '' }
  const title = String(detail?.after_fg_title || '').trim() || (/^「([^」]*)」/.exec(String(detail?.window_line || ''))?.[1] || '').trim()
  const hay = `${title}\n${String(detail?.window_line || '')}`.toLowerCase()
  return { active: true, pass: hay.includes(keyword.toLowerCase()), keyword, actualTitle: title }
}

export async function grabCuFilmFrame(): Promise<{ url: string } | null> {
  try {
    const raw = await cuDaemonCall({ action: 'screen', modelw: 480, modelq: 55, model_only: true })
    const f = raw?.ok ? frameFromShot(raw) : null
    return f?.url ? { url: f.url } : null
  } catch {
    return null
  }
}

/** batch 段边界护栏（软件无关）：任意一步执行后前台窗口句柄变了或弹出系统模态框，立即停段回图——
 *  后续步骤是按旧截图坐标规划的，窗口变了再跑就是盲坐标事故。返回 nextHwnd 供调用方推进基线。 */
export function checkCuSegmentWindowChange(
  stepAction: string,
  baselineHwnd: number,
  detail: Record<string, any>,
): { stop: boolean; hwnd: number; reason: string } {
  const afterHwnd = Number(detail?.after_fg_hwnd) || Number(detail?.hwnd) || 0
  const base = baselineHwnd > 0 ? baselineHwnd : (Number(detail?.prev_fg_hwnd) || afterHwnd)
  if (detail?.ok === false || detail?.interrupted) return { stop: false, hwnd: base, reason: '' }
  const a = String(stepAction || '').toLowerCase()
  if (a !== 'window' && detail?.after_is_dialog === true && afterHwnd !== base) {
    return { stop: true, hwnd: afterHwnd, reason: 'dialog_opened' }
  }
  if (base > 0 && afterHwnd > 0 && afterHwnd !== base) {
    return { stop: true, hwnd: afterHwnd, reason: 'window_changed' }
  }
  return { stop: false, hwnd: base || afterHwnd, reason: '' }
}

export function formatWindowTruth(j: Record<string, any>): { window_line: string; note: string } {
  const title = String(j?.after_fg_title || '').trim()
  const proc = String(j?.after_fg_proc || '').trim()
  const cls = String(j?.after_fg_cls || '').trim()
  const hwnd = Number(j?.after_fg_hwnd) || 0
  const line = title || proc ? `「${title || proc}」${proc ? ` (${proc})` : ''}${hwnd ? ` hwnd=${hwnd}` : ''}${cls ? ` class=${cls}` : ''}` : ''
  const isDlg = j?.after_is_dialog === true
  const note = (j?.fg_changed || isDlg)
    ? `\n【${j?.fg_changed ? '窗口已切换' : '当前为系统对话框'}${isDlg ? '·系统模态框' : ''}】动作后前台窗口为${line || '新窗口'}（动作前 hwnd=${j?.prev_fg_hwnd || '未知'}）。请核对这是否是你预期打开的子窗口：若不是预期目标（例如只想打开编辑/发表界面却弹出了选择文件/另存为框），不要在弹窗里继续乱点或输入，先用 key Esc 或 click(target="取消") 关闭并回到目标任务窗口，再重新核对入口。`
    : (line ? `\n[当前前台窗口：${line}]` : '')
  return { window_line: line, note }
}

export type CuSegmentStopKind = '' | 'fail' | 'human_takeover' | 'window_changed' | 'dialog_opened' | 'visual_checkpoint' | 'expect_mismatch'

/** 普通 batch 与流式 batch 共用的段结果汇总（保持同一套暂停/护栏文案与 ok/partial/verified 语义） */
export function buildCuSegmentOutcome(opts: {
  results: Array<{ step: number; action: string; ok: boolean; detail?: any }>
  total: number
  elapsed: number
  stopKind: CuSegmentStopKind
  stopText?: string
  shot?: Cfg | null
}): Cfg {
  const { results, total, elapsed, stopKind, shot } = opts
  const executed = results.filter((r) => !r.detail?.skipped)
  const done = executed.filter((r) => r.ok).length
  const skippedCount = Math.max(0, total - executed.length)
  const brief = executed.map((r) => {
    const tag = r.detail?.pause_visual ? 'pause' : r.detail?.batch_stop_kind || r.detail?.expect_keyword ? 'ok(边界停)' : r.ok ? 'ok' : 'fail'
    return `${r.step}.${r.action}:${tag}`
  }).join(' → ') || '（无已执行步骤）'
  const paused = stopKind === 'window_changed' || stopKind === 'dialog_opened' || stopKind === 'visual_checkpoint' || stopKind === 'expect_mismatch'
  const lastDetail = executed[executed.length - 1]?.detail || {}
  const wtEnd = formatWindowTruth(lastDetail || {})
  const winLine = String(shot?.window_line || lastDetail.window_line || wtEnd.window_line || '')
  const imgs = shot?.model_images || []
  const uiImgs = shot?.images || []
  const hasFrame = imgs.length > 0
  const frameNote = hasFrame ? `最新画面已附在本条结果里，直接看新截图决定下一步，无需再调 screenshot。${String(imgs[imgs.length - 1]?.coord || '').slice(0, 120)}` : ''

  if (stopKind === 'human_takeover') {
    return {
      ok: false, interrupted: 'human_takeover', partial: skippedCount > 0,
      summary: `批量操作已暂停：用户接管（${done}/${total}）`,
      for_model: `批量操作被人工接管中断：${brief}。后续步骤已停止，请停止抢占键鼠并等待用户确认。`,
      label: '桌面 › 批量操作', model_images: imgs, images: uiImgs, elapsed_ms: elapsed,
    }
  }

  const writeStepsOk = executed.filter((r) => r.ok && isComputerUseDangerous({ action: r.action }, ''))
  const lastWriteStep = writeStepsOk[writeStepsOk.length - 1]
  const batchVerified = !stopKind && skippedCount === 0 && !!lastWriteStep && lastWriteStep.detail?.verified === true
  const fileTotal = executed.reduce((sum, r) => sum + (Number(r.detail?.files_pasted) || 0), 0)
  const fileWarn = fileTotal > 0 ? `【注意】批内 ${fileTotal} 个文件只是写入剪贴板并执行了粘贴按键，未经核验接收/发送，必须核对画面消息区出现文件气泡才能汇报已发送！` : ''

  let forModel = ''
  if (stopKind === 'visual_checkpoint') {
    forModel = `本段已在检查点正常暂停交回画面（已执行 ${done} 步）：${brief}。「等待文字」步骤在自绘界面用本地文字探针读不到内容（不代表画面里没出现目标），因此本段在此提前暂停，后续 ${skippedCount} 步未执行。请直接看最新附图判断目标是否已出现：若已出现，直接从当前状态继续完成剩余目标，严禁重做前面已成功的步骤。${frameNote}`
  } else if (stopKind === 'expect_mismatch') {
    const kw = String(lastDetail.expect_keyword || '').slice(0, 30)
    const at = String(lastDetail.expect_actual_title || lastDetail.after_fg_title || '').slice(0, 40) || '未知'
    forModel = `本段在 expect 预期核对处暂停（已执行 ${done} 步）：${brief}。第 ${executed[executed.length - 1]?.step || done} 步后当前窗口标题为「${at}」，未包含预期关键词「${kw}」，后续 ${skippedCount} 步已自动取消（未执行，未拿旧计划盲点）。若这是标题不变的页内切换，直接看过程胶片与最后一张最新原图判断目标是否其实已出现：已达成则继续剩余目标，未达成就按实际画面调整步骤；严禁重做已成功步骤。${frameNote}`
  } else if (stopKind === 'window_changed' || stopKind === 'dialog_opened') {
    const what = stopKind === 'dialog_opened' ? '弹出了系统对话框' : '前台窗口已切换'
    forModel = `本段已在窗口边界自动停止（已执行 ${done} 步）：${brief}。第 ${executed[executed.length - 1]?.step || done} 步执行后${what}，后续 ${skippedCount} 步的坐标是按旧画面规划的，为避免点错新窗口已自动取消（未执行）。请根据最新画面里的新窗口重新定位后续目标；严禁重做已成功的步骤。${frameNote}${winLine ? `\n[当前窗口：${winLine}]` : ''}`
  } else if (stopKind === 'fail') {
    const reason = String(opts.stopText || '步骤执行失败').slice(0, 200)
    forModel = `批量操作未全部完成（已成功 ${done} 步）：${brief}。失败原因：${reason}。后续步骤已停止未执行；已成功的输入/点击已经完成，严禁从头重做整批，只补未完成的目标。${frameNote}${wtEnd.note}`
  } else {
    forModel = `批量操作全部成功（本地连续执行 ${elapsed}ms，共 ${done} 步）：${brief}。${fileWarn}${shot?.for_model || '请核对最新画面结果。'}${wtEnd.note}`
  }
  return {
    ok: stopKind !== 'fail',
    executed_steps: done,
    ...(paused ? { segment_paused: true, partial: true, skipped_steps: skippedCount } : {}),
    ...(stopKind === 'fail' ? { partial: done > 0, skipped_steps: skippedCount } : {}),
    window_line: winLine,
    verified: batchVerified,
    ...(batchVerified ? { reply: String(lastWriteStep!.detail.reply || lastWriteStep!.detail.summary || '') } : { reply: '' }),
    summary: stopKind === 'fail' ? `批量操作中断（${done}/${total}）` : paused ? `批量操作到检查点暂停（已执行 ${done} 步，跳过 ${skippedCount} 步）` : `批量操作完成（${done}/${total} · ${elapsed}ms）`,
    for_model: forModel,
    label: '桌面 › 批量操作',
    model_images: imgs,
    images: uiImgs,
    elapsed_ms: elapsed,
    ...(shot?.fence_frame ? { fence_frame: shot.fence_frame } : {}),
  }
}

export async function captureCuSegmentFrame(opts: { convId?: string; dataDir?: string; cfgStore?: ConfigStore; logUsage?: (entry: Cfg) => void } = {}): Promise<Cfg | null> {
  const runOpts = { convId: opts.convId, dataDir: opts.dataDir, cfgStore: opts.cfgStore, logUsage: opts.logUsage }
  let shot: Cfg | null = null
  try { shot = await runComputerUse({ action: 'screenshot', compare: false, __skipPanelShot: true }, runOpts) } catch { /* 走内存直出兜底 */ }
  if (Array.isArray(shot?.model_images) && shot!.model_images.length) return shot
  try {
    const raw = await cuDaemonCall({ action: 'screen', modelw: 1280, modelq: 68, model_only: true })
    const f = raw?.ok ? frameFromShot(raw) : null
    if (f) return { ...(shot || {}), model_images: [f], images: [f.url], for_model: shot?.for_model || f.coord || '' }
  } catch { /* 忽略 */ }
  return shot
}

/** 顺序执行批量步骤：中间步骤不出图；任一步失败/接管、非预期窗口切换/弹系统框、自绘检查点均立即停止后续，结束统一补最新截图 */
export async function executeCuBatchSteps(
  steps: Cfg[],
  opts: { convId?: string; dataDir?: string; cfgStore?: ConfigStore; logUsage?: (entry: Cfg) => void; t0?: number; hwnd?: number; baselineHwnd?: number; skipFilmstrip?: boolean; skipEndShot?: boolean; runComputerUseFn?: typeof runComputerUse; grabFrameFn?: () => Promise<{ url: string } | null> } = {},
): Promise<Cfg> {
  const t0 = opts.t0 ?? Date.now()
  const list = steps.slice(0, 30)
  const runOpts = { convId: opts.convId, dataDir: opts.dataDir, cfgStore: opts.cfgStore, logUsage: opts.logUsage }
  const runFn = opts.runComputerUseFn || ((a: Cfg) => runComputerUse(a, runOpts))
  const grabFn = opts.grabFrameFn || (opts.runComputerUseFn ? null : grabCuFilmFrame)
  const interFrames: Array<{ url: string; label: string }> = []
  const results: Array<{ step: number; action: string; ok: boolean; detail?: any }> = []
  let stopKind: CuSegmentStopKind = ''
  let stopText = ''
  let segHwnd = Number(opts.baselineHwnd || opts.hwnd) || 0
  for (let i = 0; i < list.length; i++) {
    const st = list[i]!
    const sa = String(st.action || '').toLowerCase()
    if (sa === 'batch' || sa === 'macro_run') {
      stopKind = 'fail'
      stopText = '批量步骤不允许嵌套 batch/macro_run'
      break
    }
    const baseStep: Cfg = { ...(opts.hwnd ? { hwnd: opts.hwnd } : {}), __skipPanelShot: true, __inBatch: true }
    let r = await runFn({ ...baseStep, ...st, action: sa, observe: false })
    let ok = r?.ok !== false && r?.interrupted !== 'human_takeover'
    let usedFallback = false
    if (!ok && r?.interrupted !== 'human_takeover' && st.fallback && typeof st.fallback === 'object') {
      const fbAction = String(st.fallback.action || '').toLowerCase()
      if (fbAction && fbAction !== 'batch' && fbAction !== 'macro_run') {
        const fr = await runFn({ ...baseStep, ...st.fallback, action: fbAction, observe: false })
        if (fr?.ok !== false && fr?.interrupted !== 'human_takeover') { r = fr; ok = true; usedFallback = true }
      }
    }
    results.push({ step: i + 1, action: usedFallback ? `${sa}→fallback` : sa, ok, detail: r })
    if (!ok) {
      stopKind = r?.interrupted === 'human_takeover' ? 'human_takeover' : 'fail'
      stopText = String(r?.summary || r?.for_model || '步骤执行失败').slice(0, 200)
      break
    }
    if (r?.pause_visual) { stopKind = 'visual_checkpoint'; break }
    const chk = checkCuSegmentWindowChange(sa, segHwnd, r || {})
    if (chk.stop) {
      stopKind = chk.reason === 'dialog_opened' ? 'dialog_opened' : 'window_changed'
      break
    }
    if (chk.hwnd > 0) segHwnd = chk.hwnd
    const exp = checkCuStepExpect(st.expect, r || {})
    if (exp.active && !exp.pass) {
      if (r && typeof r === 'object') { r.expect_keyword = exp.keyword; r.expect_actual_title = exp.actualTitle }
      stopKind = 'expect_mismatch'
      break
    }
    // 还将继续执行后续步骤时，保留前 ≤3 个中间过程帧（内存小图），段尾与最新原图一起拼四格胶片
    if (i < list.length - 1 && !opts.skipFilmstrip && interFrames.length < 2 && grabFn && sa !== 'wait') {
      try {
        const fr = await grabFn()
        if (fr?.url) interFrames.push({ url: fr.url, label: `第${i + 1}步(${sa})后` })
      } catch { /* 抓中间帧失败不影响执行 */ }
    }
  }
  const needShot = stopKind === 'fail' || stopKind === 'window_changed' || stopKind === 'dialog_opened' || stopKind === 'visual_checkpoint' || stopKind === 'expect_mismatch'
    || results.some((r) => r.ok && isComputerUseDangerous({ action: r.action }, opts.dataDir || '')) || interFrames.length > 0
  let shot: Cfg | null = null
  if (opts.skipEndShot) {
    // 快速双模循环由外层统一抓一张内存帧喂模型，批内不重复拍尾部截图
  } else if (opts.runComputerUseFn) {
    if (needShot) {
      try {
        const s = await opts.runComputerUseFn({ action: 'screenshot', compare: false }, runOpts)
        shot = s?.ok !== false ? s : null
      } catch { /* 忽略 */ }
    }
  } else if (needShot) {
    shot = await captureCuSegmentFrame(opts)
  }
  const out = buildCuSegmentOutcome({ results, total: list.length, elapsed: Date.now() - t0, stopKind, stopText, shot })
  return attachCuFilmstripToOutcome(out, interFrames, shot)
}

export async function attachCuFilmstripToOutcome(out: Cfg, interFrames: Array<{ url: string; label: string }>, shot: Cfg | null): Promise<Cfg> {
  const finalImg = shot?.model_images?.slice(-1)?.[0]
  if (!interFrames.length || !finalImg?.url) return out
  const film = await buildCuFilmstrip([...interFrames, { url: String(finalImg.url), label: '当前最新画面' }]).catch(() => null)
  if (!film) return out
  out.model_images = [
    { url: film.url, path: 'memory://filmstrip.jpg', coord: filmstripCoordNote() },
    { ...finalImg },
  ]
  out.filmstrip = true
  out.for_model = `${String(out.for_model || '')}\n已附「过程胶片拼图」（格号 1→N 展示各步之后的变化）与最后一张当前原图；点击坐标一律按最后那张当前原图估。`
  return out
}


/**
 * Freefall early_done 提前收尾（移植 loop.py early_done_threshold=0.8）：
 * 一轮成功的写操作并拿到最新画面后，在发起下一轮大模型规划前，先用快速决策模型判定 step_done。
 * 高置信已完成则直接结束任务，省掉收尾的一整轮规划模型调用与全量上下文输入。
 */
export async function checkCuEarlyDone(opts: {
  cfgStore?: ConfigStore
  taskText: string
  contextText: string
  imageUrl?: string
  convId?: string
  logUsage?: (entry: Cfg) => void
}): Promise<{ done: boolean; reason: string }> {
  if (!opts.cfgStore || (!opts.imageUrl && !opts.contextText.trim())) return { done: false, reason: '' }
  const cfg = loadConfig(opts.cfgStore)
  const prov = pickCuDecideModel(cfg)?.prov || null
  if (prov && providerSlotWait(providerReqKey(prov), providerRpm(prov)) > 10) return { done: false, reason: 'rate_limited' }
  const ans = await cuDecide(opts.cfgStore, {
    question: `用户目标「${opts.taskText.slice(0, 120)}」是否已经完全达成？注意：仅打开应用、仅进入会话、或仅把文字填进输入框但尚未提交结果，都不算达成，必须回答 no。`,
    contextText: opts.contextText.slice(0, 2000),
    imageUrl: opts.imageUrl,
    // chat.ts 侧 Promise.race 450ms 即放行进入下一轮规划，此处超时收紧到 700ms 让底层 fetch 及时中止，避免放弃等待后 HTTP 还在后台跑 4s 白占 RPM 窗口
    timeoutMs: 700,
  })
  logCuDecideUsage(opts.logUsage, opts.convId || '', ans, String(cfg.model || ''))
  return { done: isDecideConfirmed(ans), reason: ans.reason || '' }
}
