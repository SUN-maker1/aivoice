// 语音全双工桌面操控桥（Skydive voice-live）：
// 浏览器麦克风 → PCM16/16kHz 经 /api/cu/voice → 本服务 → 千问 Omni Realtime（turn_detection=server_vad）；
// 屏幕帧 1fps 喂模型（仅在用户说话窗口内喂帧给模型防陈旧帧堆积；空闲期仅推给面板预览）；
// 模型边听边说边经 function call 下发桌面操作（复用 runComputerUse 全部护栏/接管检测/急停）；
// 打断链路：speech_started → 立即作废排队工具 + response.cancel（生成中时）+ 浏览器清空播放队列；
// 权限：默认权限/未显式配置权限模式下写操作经本 WS 弹内联确认卡（once / session 本会话允许 / reject），bypass 或已会话放行免卡。
type Cfg = Record<string, any>
import type { ConfigStore } from '../../config.js'
import { loadConfig } from '../../config.js'
import type { SessionStore } from '../../store.js'
import { providerForModel } from '../../llm.js'
import {
  runComputerUse, isComputerUseDangerous, captureCuRealtimeFrame,
  beginComputerUseTurn, prewarmComputerUse, resumeAfterHumanGate, computerUseStatus,
} from './computerUse.js'
import { sessionApproved, approveSessionTool } from '../../tools.js'
import { permMode } from '../agent/permissions.js'
import { tokenOk } from '../../auth.js'
import {
  CuRealtimeSession, realtimeWsUrl, detectRealtimeProtocol, isRealtimeModelName,
  mapRtToolToDesktop, briefRtResult, labelRtTool, CU_REALTIME_TOOLS,
} from './cuRealtime.js'
import { recordLatency } from './cuLatency.js'
import { llmOnce } from '../llm/llmonce.js'
import { pickLocateModel } from './cuVisionLocate.js'
import { fenceFromFrameMeta, fenceMatches, readLiveForegroundFence, actionNeedsFrameFence } from './cuFrameFence.js'
import { isFileOrSendGoal, claimsDoneSuccess, buildOutcomeVerifyQuestion, runOutcomeEvidenceCheck } from './cuOutcomeGate.js'

const VOICE_INSTRUCTIONS = [
  '你是用户的实时电脑操控语音伙伴（类似 GPT 实时桌面助手）：用户通过麦克风和你说话，你能实时看到电脑屏幕画面，并通过工具直接操作电脑。',
  '【说话风格】回答务必口语化、简短自然，像真人搭档一样先一句话说你要做什么或结果，不要念长列表、不要 Markdown、不要念坐标数字。一次回话控制在两三句以内。',
  '【干活原则】能自己完成的桌面操作直接调用工具做，不要只嘴上说「我帮你点」却不调工具；没在本轮通过工具拿到屏幕信息前，严禁声称「我刚看了/我看到了」，不知道当前屏幕内容就调 screenshot 或基于工具结果回答；干活时少念长计划，能直接调工具就先调工具，最后口语汇报一两句说清。',
  '【速度与方法】多步明确流程用一次 batch（步骤可带 fallback 和 wait_for 条件等待）；有标准控件优先 ui_tree/uia/click_text/#编号；图标或自绘界面用 vision_click；打字用 type，快捷键用 key（写 enter、ctrl+s、alt+tab 等即可）。等加载或等结果用 wait_for 本地等到，不要反复盲等。打开软件用 focus_app 一次到位并复用已运行实例。',
  '【坐标】click 等坐标工具的 x、y 传你当前看到画面的 0~1000 归一化数字（左上 0,0、右下 1000,1000，正中央 500,500，不要传数组），系统自动换算屏幕物理坐标。拿不准位置先用 vision_click。',
  '【人类边界】遇到扫码、手机确认、密码/验证码：用口语简短告诉用户「请你扫码/输入密码，好了我接着来」，并调用 wait_for(condition=登录后目标状态, timeout_ms=30000) 本地等他完成。用户手动操作键鼠时系统会自动让权暂停，不要和用户抢鼠标。用户中途开口打断你时立即听新的指令，丢弃旧计划。',
  '【发本地文件（软件无关通用方法）】用户要把本机文件发给任意聊天软件/接收人时：若用户只给了文件名没给完整路径，先调 find_file(query=文件名) 在桌面/下载目录查真实绝对路径（严禁猜 C:\\Users 路径）；确认目标软件与接收对象聊天窗口已打开（核对顶部标题）且底部输入框已聚焦后，用 key(keys="ctrl+v", files=[真实完整路径...]) 粘贴文件（确认画面里输入区已出现附件预览或确认框后，再 key(keys="enter") 提交）。工具说「文件已入剪贴板」只代表按键发出了，不代表已发送！若粘贴后弹出确认发送窗口就再按 enter 或点击发送；若软件不支持 Ctrl+V 文件，用 find_file 路径走附件/回形针按钮的系统文件对话框 type(完整路径)+key(enter)。严禁用坐标 drag 拖桌面图标。只有 finish 前的系统画面核验通过后才可以口语说已发好；系统核验未通过时必须按提示继续干或如实说未确认，严禁拿旧消息冒充或重复粘贴。重要路径可记进 vfs notes.md。',
  '【完成】一个阶段做完后调用 finish(summary=口语化的一句话总结)，或直接简短口语回答用户的问题。',
].join('\n')

const COORD_WRITE = new Set(['click', 'double_click', 'right_click', 'drag', 'vision_click', 'click_text', 'key', 'type', 'scroll', 'batch', 'uia', 'focus_app', 'macro_run', 'wechat_send', 'send_message'])

function describeConfirm(toolArgs: Cfg): string {
  const a = String(toolArgs.action || '')
  if (a === 'batch') return `批量操作（${Array.isArray(toolArgs.steps) ? toolArgs.steps.length : 0} 步）`
  if (a === 'click') return toolArgs.target ? `点击「${String(toolArgs.target).slice(0, 40)}」` : `点击坐标 (${toolArgs.x ?? 0}, ${toolArgs.y ?? 0})`
  if (a === 'type') return `输入文字「${String(toolArgs.text || '').slice(0, 30)}」`
  if (a === 'key') return Array.isArray(toolArgs.files) && toolArgs.files.length ? `粘贴 ${toolArgs.files.length} 个文件并按键 ${toolArgs.keys || ''}` : `按键 ${String(toolArgs.keys || '')}`
  if (a === 'focus_app') return `打开/聚焦「${toolArgs.target || ''}」`
  if (a === 'vision_click') return `点击目标「${String(toolArgs.query || '').slice(0, 30)}」`
  if (a === 'send_message' || a === 'wechat_send') return `给「${toolArgs.match || ''}」发消息`
  return `${a} ${toolArgs.target || toolArgs.text || toolArgs.keys || ''}`.trim().slice(0, 80)
}

function guardToken(store: ConfigStore, token: string): boolean {
  return tokenOk(store, token)
}

export function cuVoiceWsHandler(deps: { store: ConfigStore; sessions: SessionStore }) {
  return (c: any) => {
    const token = String(c.req.query('token') || c.req.header('x-access-token') || '')
    if (!guardToken(deps.store, token)) {
      return { onOpen: (_e: unknown, ws: any) => { try { ws.close(1008) } catch { /* ignore */ } }, onMessage: () => {}, onClose: () => {} }
    }

    return {
      onOpen: (_e: unknown, ws: any) => {
        const raw = ws.raw ?? ws
        let session: CuRealtimeSession | null = null
        let started = false
        let closed = false
        let convId = String(c.req.query('conv_id') || '')
        let modelName = String(c.req.query('model') || '')
        let generation = 0
        let generating = false
        let toolRunning = false
        let pausedTakeover = false
        let userSpeaking = false
        let toolChain: Promise<void> = Promise.resolve()
        let pumpTimer: NodeJS.Timeout | null = null
        const pendingConfirms = new Map<string, { resolve: (d: string) => void; timer: NodeJS.Timeout }>()
        const sessionT0 = Date.now()
        let stepsDone = 0

        const sendClient = (obj: Cfg) => {
          if (closed) return
          try { ws.send(JSON.stringify(obj)) } catch { /* ignore */ }
        }
        const sendPhase = (phase: string, detail = '') => sendClient({ type: 'cu_voice_phase', phase, detail })

        const cleanup = () => {
          if (closed) return
          closed = true
          if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null }
          for (const [, p] of pendingConfirms) { clearTimeout(p.timer); p.resolve('reject') }
          pendingConfirms.clear()
          try { session?.close() } catch { /* ignore */ }
          session = null
          if (started) {
            recordLatency({ kind: 'rt_session', action: 'voice_live', elapsed_ms: Date.now() - sessionT0, steps: stepsDone, ok: true })
          }
        }

        const askConfirm = (toolArgs: Cfg): Promise<boolean> => {
          let cid = ''
          return new Promise<string>((resolve) => {
            cid = `vc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
            const timer = setTimeout(() => {
              if (pendingConfirms.delete(cid)) resolve('reject')
            }, 30_000)
            timer.unref?.()
            pendingConfirms.set(cid, { timer, resolve })
            sendClient({ type: 'cu_confirm', id: cid, action: String(toolArgs.action || ''), summary: describeConfirm(toolArgs) })
          }).then((d) => {
            if (d === 'session') { approveSessionTool(convId, 'cu_desktop'); return true }
            return d === 'once'
          })
        }

        const ensureAuthorized = async (toolArgs: Cfg): Promise<boolean> => {
          if (!isComputerUseDangerous(toolArgs, deps.store.dataDir)) return true
          const cfg = loadConfig(deps.store)
          const explicit = !!String(cfg?.perm_mode || '').trim()
          const mode = permMode(cfg)
          const need = (explicit ? mode !== 'bypass' : true) && !sessionApproved(convId, 'cu_desktop')
          if (!need) return true
          return askConfirm(toolArgs)
        }

        let finishHoldCount = 0
        let writeRunSeq = 0
        const handleToolCalls = async (calls: Array<{ id: string; name: string; args: Cfg }>, _text: string, genAtCall: number) => {
          if (closed || !session) return
          toolRunning = true
          const outputs: Array<{ id: string; text: string }> = []
          let viewSpec: { hwnd?: number; scope?: string; match?: string } | null = null
          let abortBatchByNewInstruction = false
          let slotUsed = false
          sendPhase('tool', `执行 ${calls.length} 个动作…`)

          try {
            for (const call of calls) {
              if (closed || !session) { outputs.push({ id: call.id, text: '会话已结束，动作未执行。' }); continue }
              if (genAtCall !== generation) {
                // 用户已开口说新指令：不执行过期动作，但补齐 function_call_output 保持会话项配对干净
                abortBatchByNewInstruction = true
                outputs.push({ id: call.id, text: '用户提出了新指令，本次旧计划的动作未执行，请按最新语音指令处理。' })
                continue
              }
              if (call.name === 'finish') {
                const summary = String(call.args?.summary || '已完成当前这一步。')
                const claimsSuccess = claimsDoneSuccess(summary)
                const needVerify = claimsSuccess && (isFileOrSendGoal(_text) || isFileOrSendGoal(summary) || finishHoldCount > 0 || (writeRunSeq > 0 && /发|文件|消息|传/.test(summary)))
                if (needVerify && session && !closed) {
                  const vf = await captureCuRealtimeFrame(960, 60).catch(() => null)
                  if (vf) sendClient({ type: 'cu_frame', image: `data:image/jpeg;base64,${vf.b64}`, meta: { w: vf.width, h: vf.height, ox: vf.ox, oy: vf.oy } })
                  const v = vf
                    ? await runOutcomeEvidenceCheck({ cfgStore: deps.store }, buildOutcomeVerifyQuestion(_text || summary, summary), `data:image/jpeg;base64,${vf.b64}`)
                    : { hold: false, verified: false, reason: '', error: 'no-frame' }
                  if (!v.verified) {
                    finishHoldCount += 1
                    if (!v.error && finishHoldCount < 2) {
                      outputs.push({
                        id: call.id,
                        text: `【系统画面核验未通过——严禁向用户说已发好/已完成】最新屏幕画面里未看到目标已发送的证据${v.reason ? `（判据：${v.reason}）` : ''}。你刚才若只执行了 key 文件粘贴，那只是把文件放进剪贴板并按了键，不代表聊天软件收到了文件！请立即继续调用工具真正完成（确认输入框聚焦→粘贴→看附件预览→回车/点发送→核对消息区文件气泡；文件路径不全用 find_file），完成后再调 finish。`,
                      })
                      continue
                    }
                    outputs.push({
                      id: call.id,
                      text: `【系统核验未能确认成功——必须如实汇报】本地画面核验没有确认目标已经达成（${v.error ? `核验通道异常：${v.error.slice(0, 40)}` : `画面判据：${v.reason || '未看到目标气泡'}`}）。请只用一句口语如实告诉用户：操作已经执行了，但我还没在聊天记录里确认到文件/消息已发出，请你瞄一眼屏幕看看，没发出去的话告诉我一声我再处理。绝对不能说「已经发好了/发过去了」。`,
                    })
                    continue
                  }
                }
                outputs.push({ id: call.id, text: `画面核验已确认结果（或无需额外核验），请直接用口语简短如实向用户汇报这个结果（不要念列表）：${summary}` })
                continue
              }

              const isWrite = COORD_WRITE.has(call.name)
              if (isWrite && slotUsed) {
                outputs.push({ id: call.id, text: '为避免界面变化后按旧画面连点，这一步未在本轮执行；看完最新画面后如需继续请再下发（或合并进 batch）。' })
                continue
              }
              if (isWrite) slotUsed = true

              if (call.name === 'screenshot') {
                const a = call.args || {}
                viewSpec = { ...(a.hwnd ? { hwnd: Number(a.hwnd) } : {}), ...(a.match ? { match: String(a.match) } : {}), ...(a.scope === 'full' ? { scope: 'full' } : {}) }
                // DashScope VAD 下无真实语音时往 input_image_buffer 塞图必报 append image before append audio；
                // 所以模型主动要看屏时，用本地 VL 模型给画面出一段简短客观文字描述返回给它（软件无关、不碰音频缓冲），同时推预览给面板。
                let desc = ''
                try {
                  const f = await captureCuRealtimeFrame(960, 60, viewSpec || undefined)
                  if (f && session && !closed) {
                    sendClient({ type: 'cu_frame', image: `data:image/jpeg;base64,${f.b64}`, meta: { w: f.width, h: f.height, ox: f.ox, oy: f.oy } })
                    const vcfg = loadConfig(deps.store)
                    const picked = pickLocateModel(vcfg)
                    if (picked) {
                      const msgs = [{ role: 'user', content: [
                        { type: 'text', text: '用不超过 70 字的中文简述这张电脑屏幕画面：前台是什么软件/窗口、当前界面主要状态、最显眼的目标按钮或文字位置。只写事实，不要推测用户意图。' },
                        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${f.b64}` } },
                      ] }] as any
                      const t0v = Date.now()
                      desc = String((await llmOnce(deps.store, vcfg, msgs, {
                        model: picked.model,
                        provider: picked.prov || undefined,
                        maxTokens: 140,
                        timeoutMs: 7000,
                        onUsage: (u) => {
                          try {
                            deps.sessions?.logUsage({
                              provider: String(picked.prov?.name || picked.prov?.id || ''), model: picked.model,
                              prompt: u.prompt, completion: u.completion, cached: u.cached, cost: null, kind: 'cu_vision',
                            })
                          } catch { /* ignore */ }
                        },
                      })) || '').trim()
                      recordLatency({ kind: 'cu_locate', action: 'describe_screen', model: picked.model, elapsed_ms: Date.now() - t0v, ok: !!desc })
                    }
                  }
                } catch { /* 描述失败走兜底文案 */ }
                outputs.push({ id: call.id, text: desc ? `当前屏幕画面文字简述：${desc}（如需点击位置可结合 vision_click 或你的操作工具）` : '当前屏幕简述暂不可用，请用 vision_click(query=目标元素描述) 做视觉定位操作。' })
                continue
              }

              const frameMeta = session.lastFrame || null
              const toolArgs = mapRtToolToDesktop(call.name, call.args || {}, frameMeta)
              if (!toolArgs) {
                outputs.push({ id: call.id, text: `未知工具 ${call.name}，未执行。` })
                continue
              }
              if ((call.name === 'type' && !toolArgs.text) || (call.name === 'key' && !toolArgs.keys)
                || (call.name === 'vision_click' && !toolArgs.query) || (call.name === 'focus_app' && !toolArgs.target)
                || (call.name === 'wechat_send' && !toolArgs.match) || (call.name === 'send_message' && (!toolArgs.app || !toolArgs.match))) {
                outputs.push({ id: call.id, text: `工具 ${call.name} 缺少必填参数，未执行。` })
                continue
              }
              if (pausedTakeover && isComputerUseDangerous(toolArgs, deps.store.dataDir)) {
                outputs.push({ id: call.id, text: '之前检测到用户手动接管键鼠，当前处于让权暂停中；请先口头与用户确认并等待用户说「继续」或点击恢复后再操作。' })
                continue
              }

              if (isWrite && actionNeedsFrameFence(toolArgs)) {
                const planFence = fenceFromFrameMeta(frameMeta)
                if (planFence) {
                  const cur = await readLiveForegroundFence()
                  if (cur && !fenceMatches(planFence, cur, 28, 28)) {
                    outputs.push({ id: call.id, text: '帧代际栅栏拦截：当前前台窗口已切换或移动，这次旧画面的坐标/按键动作未执行。请重新看最新屏幕（vision_click 或先 focus_app 锁定目标窗口）再执行。' })
                    sendClient({ type: 'cu_voice_tool', tool: call.name, label: '画面已切换拦截', summary: '旧坐标已过期未执行', ok: false, ms: 0 })
                    continue
                  }
                }
              }

              const allowed = await ensureAuthorized(toolArgs)
              if (!allowed) {
                outputs.push({ id: call.id, text: '用户拒绝了这次桌面操作授权，未执行。请口头询问用户是否换种方式或先不操作，不要重试同一动作。' })
                continue
              }
              if (genAtCall !== generation) {
                abortBatchByNewInstruction = true
                outputs.push({ id: call.id, text: '等待授权期间用户输入了新指令，本动作已取消。' })
                continue
              }

              const t0 = Date.now()
              sendClient({ type: 'cu_voice_tool_start', tool: call.name, label: labelRtTool(call.name, {}) })
              if (isWrite) writeRunSeq += 1
              const res = await runComputerUse(toolArgs, {
                convId,
                dataDir: deps.store.dataDir,
                cfgStore: deps.store,
                logUsage: (entry) => { try { deps.sessions.logUsage(entry as any) } catch { /* ignore */ } },
              })
              const ms = Date.now() - t0
              stepsDone += 1
              recordLatency({ kind: 'rt_tool', action: call.name, ok: res?.ok !== false, elapsed_ms: ms, note: String(res?.summary || '').slice(0, 120), model: modelName })
              sendClient({ type: 'cu_voice_tool', tool: call.name, label: labelRtTool(call.name, res), summary: String(res?.summary || '').slice(0, 160), ok: res?.ok !== false, ms })

              if (res?.interrupted === 'human_takeover') {
                pausedTakeover = true
                sendClient({ type: 'cu_voice_paused', message: '检测到人工接管键鼠，已自动暂停' })
                outputs.push({ id: call.id, text: '检测到用户手动操作键鼠，系统已让权暂停。请停止自动操作并用口语简短告知用户：检测到你在操作电脑，我先暂停了，需要继续时告诉我「继续」或点面板上的恢复按钮。' })
                break
              }
              outputs.push({ id: call.id, text: briefRtResult(call.name, res) })
            }

          } catch (e: any) {
            sendClient({ type: 'cu_voice_error', message: `工具执行异常：${String(e?.message || e).slice(0, 120)}` })
          } finally {
            toolRunning = false
          }

          // 先给本批每个 function_call 补齐配对的 function_call_output（保持会话项配对完整），再决定是否取新帧续答
          for (const call of calls) {
            if (!outputs.some((o) => o.id === call.id)) outputs.push({ id: call.id, text: '该调用已中断/未执行。' })
          }
          for (const o of outputs) {
            try { session?.addToolOutput(o.id, o.text) } catch { /* ignore */ }
          }
          if (!session || closed) return

          if (!abortBatchByNewInstruction && genAtCall === generation) {
            // 动作后只给右侧面板/悬浮预览发画面（不往模型 input_image_buffer 追加：VAD 下无真实语音时追加会被服务端拒绝），
            // 模型续答直接看 function_call_output 的文字结果（需要看画面时模型自己会调 screenshot 走 VL 简述或 vision_click）。
            try {
              const f = await captureCuRealtimeFrame(960, 55, viewSpec || undefined)
              if (f && !closed && session) {
                sendClient({ type: 'cu_frame', image: `data:image/jpeg;base64,${f.b64}`, meta: { w: f.width, h: f.height, ox: f.ox, oy: f.oy } })
              }
            } catch { /* 预览帧失败不阻断续答 */ }
          }

          // 用户说新指令打断时：只回填了配对用的工具结果，不发 response.create 抢用户的新语音轮
          if (abortBatchByNewInstruction || genAtCall !== generation) return
          try {
            if (session && session.isReady && !closed) {
              sendPhase('thinking', '正在看结果…')
              await session.continueAfterToolOutputs()
            }
          } catch (e: any) {
            sendClient({ type: 'cu_voice_error', message: `实时续答失败：${String(e?.message || e).slice(0, 120)}` })
          }
        }

        const startUpstream = async () => {
          if (started || closed) return
          started = true
          if (process.platform !== 'win32') {
            sendClient({ type: 'cu_voice_error', message: '语音桌面操控目前仅支持 Windows' })
            try { ws.close(1011) } catch { /* ignore */ }
            return
          }
          const cfg = loadConfig(deps.store)
          if (!convId) convId = `voice-${Date.now().toString(36)}`
          if (!modelName) {
            const mainM = String(cfg.model || '')
            modelName = isRealtimeModelName(mainM) ? mainM : ''
          }
          if (!isRealtimeModelName(modelName)) {
            sendClient({ type: 'cu_voice_error', message: '语音桌面操控需要把主模型设为实时模型（如 qwen3.8-omni-flash-realtime）' })
            try { ws.close(1011) } catch { /* ignore */ }
            return
          }
          const prov = providerForModel(cfg, modelName)
          if (!prov || !prov.api_key || !prov.base_url) {
            sendClient({ type: 'cu_voice_error', message: `模型 ${modelName} 没有可用的运营商或密钥` })
            try { ws.close(1011) } catch { /* ignore */ }
            return
          }
          const protocol = detectRealtimeProtocol(String(prov.base_url), modelName)
          const url = realtimeWsUrl(String(prov.base_url), modelName, protocol)
          const vadType = ['server_vad', 'semantic_vad', 'semantic_vad_ec'].includes(String(cfg.cu_rt_vad || '')) ? String(cfg.cu_rt_vad) : 'server_vad'

          prewarmComputerUse()
          void beginComputerUseTurn(convId).catch(() => {})
          sendClient({ type: 'cu_voice_connecting', model: modelName })

          session = new CuRealtimeSession(url, String(prov.api_key), {
            protocol,
            instructions: VOICE_INSTRUCTIONS,
            tools: CU_REALTIME_TOOLS.filter((t) => t.name !== 'open_app'),
            turnDetection: { type: vadType, silence_duration_ms: Math.min(1500, Math.max(400, Number(cfg.cu_rt_silence_ms) || 650)), prefix_padding_ms: 350 },
            voice: String(cfg.cu_rt_voice || 'Tina').trim() || 'Tina',
            audioOut: true,
            autoResponse: true,
            onSpeechStarted: () => {
              userSpeaking = true
              // 用户开口：作废排队中的旧工具批次；若模型正在说话/生成则主动取消上游响应
              generation++
              if (generating && session) session.cancelActiveResponse()
              sendPhase('listening', '正在听你说…')
            },
            onRawEvent: (m: Cfg) => {
              const t = String(m.type || '')
              if (t === 'response.created') { generating = true; sendPhase('thinking') }
              else if (t === 'response.done') { generating = false; sendPhase('idle') }
              else if (t === 'input_audio_buffer.speech_stopped') {
                userSpeaking = false
              }
              if (t === 'session.created' || t === 'session.updated') return
              sendClient({ type: 'upstream', event: m })
            },
            onToolCalls: (calls, text) => {
              const genAtCall = generation
              toolChain = toolChain.then(() => handleToolCalls(calls, text, genAtCall)).catch(() => {})
            },
            onEvent: (ev: Cfg) => {
              if (ev.status === 'cu_realtime_error' || ev.status === 'cu_realtime_closed' || ev.status === 'cu_realtime_timeout') {
                sendClient({ type: 'cu_voice_error', message: String(ev.error || '实时连接异常断开') })
                if (ev.status !== 'cu_realtime_error') {
                  try { ws.close(1011) } catch { /* ignore */ }
                }
              }
            },
          })

          try {
            await session.start()
          } catch (e: any) {
            sendClient({ type: 'cu_voice_error', message: `实时通道连接失败：${String(e?.message || e).slice(0, 180)}` })
            try { ws.close(1011) } catch { /* ignore */ }
            return
          }
          if (closed) return

          // 初始画面留给面板预览；图像进 input_image_buffer 只在用户真实说话窗口（有真麦音频在缓冲）由 pump 执行
          sendClient({ type: 'cu_voice_ready', model: modelName, conv_id: convId, vad: vadType })
          sendPhase('listening', '我在听，直接说你要做什么')
          recordLatency({ kind: 'rt_session', action: 'voice_connect', elapsed_ms: Date.now() - sessionT0, ok: true, model: modelName })

          const pumpTick = async () => {
            if (closed || !session || !session.isReady) return
            // 只在用户正在说话（需要随 VAD 提交画面给模型）或工具执行中才抓帧：空闲语音期不反复抓屏白烧 CPU/daemon
            if (userSpeaking || toolRunning) {
              try {
                if (computerUseStatus().aborted_until <= Date.now()) {
                  const f = await captureCuRealtimeFrame(960, 55)
                  if (f && session && !closed) {
                    if (userSpeaking && !toolRunning) {
                      // 说话窗口内缓冲里已有真实麦克风音频，此时 appendImage 符合 VAD 官方「语音停止自动提交音画」规则
                      session.appendImage(f.b64, { scale: f.scale, ox: f.ox, oy: f.oy, hwnd: f.hwnd, width: f.modelWidth, height: f.modelHeight })
                    }
                    sendClient({ type: 'cu_frame', image: `data:image/jpeg;base64,${f.b64}`, meta: { w: f.width, h: f.height, ox: f.ox, oy: f.oy } })
                  }
                }
              } catch { /* 单帧失败下轮再试 */ }
            }
            if (!closed) {
              pumpTimer = setTimeout(() => void pumpTick(), userSpeaking ? 950 : 700)
              pumpTimer.unref?.()
            }
          }
          pumpTimer = setTimeout(() => void pumpTick(), 350)
          pumpTimer.unref?.()
        }

        const handleClientMessage = (rawData: any) => {
          let m: Cfg
          try {
            const text = typeof rawData === 'string' ? rawData : Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData ?? '')
            m = JSON.parse(text)
          } catch { return }
          if (!m || typeof m !== 'object') return
          const t = String(m.type || '')
          if (t === 'audio') {
            const b64 = String(m.audio || '')
            if (b64 && session && session.isReady) session.appendAudio(b64)
          } else if (t === 'start') {
            if (m.conv_id) convId = String(m.conv_id)
            if (m.model) modelName = String(m.model)
            void startUpstream()
          } else if (t === 'confirm') {
            const id = String(m.id || '')
            const p = pendingConfirms.get(id)
            if (p) {
              clearTimeout(p.timer)
              pendingConfirms.delete(id)
              p.resolve(String(m.decision || 'reject'))
            }
          } else if (t === 'resume') {
            void resumeAfterHumanGate().then(() => {
              pausedTakeover = false
              sendClient({ type: 'cu_voice_resumed' })
            })
          } else if (t === 'text') {
            // 语音会话内打字插话（对齐 Skydive newest-instruction-wins）：
            // VAD 下只写 input_text 会话项 + response.create（同步原子两步，中间无 await，不会被 speech_started 插入而丢字）；
            // 串入 toolChain 排在正在执行的工具步之后，避免在工具结果回填前抢跑 response.create。
            const txt = String(m.text || '').trim()
            const cmid = String(m.client_msg_id || '')
            const disp = String(m.display_text || txt)
            const sendAck = (ok: boolean, error = '') => sendClient({
              type: 'cu_voice_text_ack', id: cmid, ok, text: disp.slice(0, 600), key: 'typed_' + (cmid || Date.now().toString(36)), ...(error ? { error } : {}),
            })
            if (!txt) { sendAck(false, '文字内容为空'); return }
            if (closed || !session || !session.isReady) { sendAck(false, '语音实时通道尚未连接就绪，请点麦克风重连或稍后再发'); return }
            generation++
            toolChain = toolChain.then(async () => {
              if (closed || !session || !session.isReady) { sendAck(false, '语音实时连接已断开'); return }
              try {
                if (generating) session.cancelActiveResponse()
                sendPhase('thinking', '正在处理你的指令…')
                session.appendUserText(txt)
                session.requestResponse()
                sendAck(true)
              } catch (e: any) {
                const msg = `文字指令发送失败：${String(e?.message || e).slice(0, 120)}`
                sendAck(false, msg)
                sendClient({ type: 'cu_voice_error', message: msg })
              }
            }).catch(() => sendAck(false, '文字指令执行队列异常'))
          } else if (t === 'stop') {
            cleanup()
            try { ws.close(1000) } catch { /* ignore */ }
          }
        }

        raw.on?.('message', (data: any) => handleClientMessage(data))
        raw.on?.('close', () => cleanup())
        raw.on?.('error', () => cleanup())

        // 若 URL 带了 model（前端常规用法）则立即连上游；否则等 start 消息
        if (modelName) void startUpstream()
      },
      onMessage: () => {},
      onClose: () => {},
    }
  }
}
