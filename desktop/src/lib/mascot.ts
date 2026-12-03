import { reactive } from 'vue'
import { activeConv, liveFor, state, toast, ui } from './state'
import { ttsBusy } from './tts'

/**
 * 吉祥物的全局情绪总线。
 * 输入卡、欢迎页、标题栏、悬浮宠物读同一个 mood，点哪一只都会有反应，
 * 不会出现「标题栏在思考、输入卡在发呆」的割裂感。
 *
 * 情绪优先级（从高到低）：
 *   love      被长按抚摸（短暂，最高优先，谁也别抢）
 *   celebrate 一轮任务正常完成（短暂）
 *   error     本轮回答报错（短暂）
 *   surprised 需要用户确认（写文件 / 跑命令确认卡）
 *   happy     刚发送 / 被点了一下（短暂）
 *   listening 正在录音
 *   speaking  正在播报 TTS
 *   working   正在跑工具 / 敲命令 / 改文件
 *   thinking  正在流式输出正文 / 用户正在打字
 *   sleepy    长时间没有任何操作
 *   idle      其余时间
 */
export type MascotMood =
  | 'idle'
  | 'curious'
  | 'thinking'
  | 'working'
  | 'listening'
  | 'speaking'
  | 'happy'
  | 'celebrate'
  | 'sad'
  | 'error'
  | 'sleepy'
  | 'love'
  | 'surprised'
  | 'wink'

/** 兼容旧命名（Mascot.vue 之前从这里取 Mood） */
export type Mood = MascotMood

const SLEEP_AFTER = 90_000
const HAPPY_MS = 1100
const ERROR_MS = 3600
const LOVE_MS = 2200
const CELEBRATE_MS = 1800
const SURPRISED_MS = 1500

export const mascot = reactive({
  mood: 'idle' as MascotMood,
  /** 0~1 语音电平，驱动聆听涟漪 / 说话声波 */
  level: 0,
  /** 最近一次真实操作时间（打字 / 点击 / 发送），用来判「犯困」 */
  lastActive: Date.now(),
  /** 临时情绪到期时间 */
  happyUntil: 0,
  sadUntil: 0,
  errorUntil: 0,
  loveUntil: 0,
  celebrateUntil: 0,
  surprisedUntil: 0,
  /** 输入框是否有草稿，由 Composer 同步进来 */
  typing: false,
  /** 悬浮宠物是否开启（持久化；默认开着，用户从「视图」或右上角 × 收起后记住） */
  petOn: localStorage.getItem('aivoice.pet') !== '0',
})

let timer: ReturnType<typeof setInterval> | undefined
let prevErr = ''
let prevStream = false
let prevConfirm = ''
let lastPokeAt = 0

/** 任何操作都算「还醒着」 */
export function touch() {
  mascot.lastActive = Date.now()
}

function clearTemps(keep: 'happy' | 'sad' | 'error' | 'love' | 'celebrate' | 'surprised') {
  if (keep !== 'happy') mascot.happyUntil = 0
  if (keep !== 'sad') mascot.sadUntil = 0
  if (keep !== 'error') mascot.errorUntil = 0
  if (keep !== 'love') mascot.loveUntil = 0
  if (keep !== 'celebrate') mascot.celebrateUntil = 0
  if (keep !== 'surprised') mascot.surprisedUntil = 0
}

/** 眯眼笑一下 */
export function cheer(ms = HAPPY_MS) {
  clearTemps('happy')
  mascot.happyUntil = Date.now() + ms
  touch()
}

/** 任务完成：撒彩带 */
export function celebrate(ms = CELEBRATE_MS) {
  clearTemps('celebrate')
  mascot.celebrateUntil = Date.now() + ms
  touch()
}

/** 出错时委屈一下 */
export function cry(ms = ERROR_MS) {
  clearTemps('error')
  mascot.errorUntil = Date.now() + ms
  touch()
}

/** 被摸：爱心眼 */
export function pet(ms = LOVE_MS) {
  clearTemps('love')
  mascot.loveUntil = Date.now() + ms
  touch()
}

/** 需要用户拍板：惊讶脸提醒一下 */
export function alerting(ms = SURPRISED_MS) {
  clearTemps('surprised')
  mascot.surprisedUntil = Date.now() + ms
  touch()
}

/** Composer 的输入框状态同步 */
export function setTyping(v: boolean) {
  if (mascot.typing === v) return
  mascot.typing = v
  if (v) touch()
}

/** 悬浮宠物开关（持久化） */
export function togglePet(on?: boolean) {
  mascot.petOn = typeof on === 'boolean' ? on : !mascot.petOn
  localStorage.setItem('aivoice.pet', mascot.petOn ? '1' : '0')
  touch()
}

const IDLE_LINES = [
  '我在呢。把要改的地方说清楚，我直接动手。',
  '先给我绑一个项目文件夹，我就能读代码、改文件、跑命令。',
  '打字的时候我会认真想，跑工具的时候我会认真盯。',
  '模型弹层里能看当前档位：聊天用轻量就够，改码建议 Pro。',
  '双击我撒星星，长按可以摸摸头。',
]
const WS_LINES = [
  '这个项目我准备好了，说「先熟悉一下」我就开始读。',
  '点右面板的「变更」，改过的每一行我都能给你看。',
  '写入默认要你确认；想少点确认，去输入栏的权限胶囊改。',
]

/** 点吉祥物：笑一下 + 说一句应景的话。双击会连发两次 poke，这里做去重 */
export function poke() {
  cheer()
  const now = Date.now()
  if (now - lastPokeAt < 350) return
  lastPokeAt = now
  const conv = activeConv()
  const pool = conv?.ws ? WS_LINES : IDLE_LINES
  toast(pool[Math.floor(Math.random() * pool.length)], 3200)
}

/** 每 400ms 统一算一次情绪，避免各处 computed 互相打架 */
export function tick() {
  const now = Date.now()

  // 电平：录音时用真实麦克风音量，播报时给一条柔和的呼吸曲线
  if (ui.recording) {
    mascot.level = ui.level
  } else if (ttsBusy()) {
    mascot.level = 0.45 + Math.sin(now / 130) * 0.28
  } else {
    mascot.level = 0
  }

  // live.error 在新一轮发送时才清空：只在「刚出现」时触发一次难过
  const live = liveFor(state.activeId)
  if (live.error && live.error !== prevErr) cry()
  prevErr = live.error

  // 需要拍板的确认卡一出现就惊讶一下（写文件 / 跑命令）
  const confirmKey = state.pendingConfirm ? String(state.pendingConfirm.id || '1') : ''
  if (confirmKey && confirmKey !== prevConfirm) alerting()
  prevConfirm = confirmKey

  // 一轮回答正常结束：庆祝一下（出错已由上面接管）
  if (prevStream && !state.streaming && !live.error) celebrate(1400)
  prevStream = state.streaming

  let m: MascotMood
  if (now < mascot.loveUntil) m = 'love'
  else if (now < mascot.errorUntil) m = 'error'
  else if (now < mascot.celebrateUntil) m = 'celebrate'
  else if (now < mascot.surprisedUntil) m = 'surprised'
  else if (now < mascot.sadUntil) m = 'sad'
  else if (now < mascot.happyUntil) m = 'happy'
  else if (ui.recording) m = 'listening'
  else if (ttsBusy()) m = 'speaking'
  else if (state.streaming) {
    m = live.runningTool || live.bashRunning || live.editRunning ? 'working' : 'thinking'
  } else if (mascot.typing) m = 'thinking'
  else if (now - mascot.lastActive > SLEEP_AFTER) m = 'sleepy'
  else m = 'idle'

  if (mascot.mood !== m) mascot.mood = m
}

export function startMascot() {
  if (timer) return
  document.addEventListener('pointerdown', touch, { passive: true })
  window.addEventListener('keydown', touch)
  timer = setInterval(tick, 400)
  tick()
}

export function stopMascot() {
  if (!timer) return
  clearInterval(timer)
  timer = undefined
  document.removeEventListener('pointerdown', touch)
  window.removeEventListener('keydown', touch)
}
