// Computer Use 思考档位自动路由：桌面操作是「感知 → 决策 → 执行」的高频循环，
// 深度思考留给首轮规划；看截图/读文本/点击执行等高频步骤自动降到 low/off，减少每步等待与 token 消耗。
// 铁律（AGENTS.md 边界第 6 条）：只改单次请求 payload 的档位，绝不回写用户外部主档位；
// 即使用户外部锁定了 persistent / xhigh，CU 内部机械感知/执行轮也必须内部降档，离开 CU 循环立即恢复主档。
import { wantsComputerUse } from '../tools/computerUse.js'

// 注意：「给某联系人发一句话」属于简单单步直达（本地 send_message/wechat_send 技能一次完成），首轮应 off；
// 旧正则把裸「发给/发到微信」也判为复杂 → DeepSeek 首轮 reasoning_effort:low 实测多出 174~395 隐藏推理 token（耗时 3~7s）。
const COMPLEX_CU_RE = /(然后|接着|整理|汇总|对比|批量|流程|先.{1,20}再|跨|多个软件|填入.*保存)/

export function isComplexCuTask(text: string): boolean {
  const t = String(text || '').trim()
  return t.length >= 45 || COMPLEX_CU_RE.test(t)
}

/** 首轮路由：命中桌面操控（含 CU 会话内追问如「继续」）时，简单单步直达 off，复杂多步最多 low 规划；用户主档已是 off/low 时不强行升档 */
export function resolveCuInitialThinkLevel(lastUserText: string, thinkLevel: string, _explicit: boolean, cuContextActive = false): string | null {
  if (!cuContextActive && !wantsComputerUse(lastUserText)) return null
  // 2026-12-23 用户拍板：主档为 Off 时，复杂多步 CU 首轮仅在单次请求 payload 上临时用 low 做规划（不回写配置、不改 UI 档位），后续执行轮回 off；简单单步仍 off
  if (thinkLevel === 'off') return isComplexCuTask(lastUserText) ? 'low' : null
  if (thinkLevel === 'low') return null
  return isComplexCuTask(lastUserText) ? 'low' : 'off'
}

const CU_PERCEPTION_ACTIONS = new Set([
  'screenshot', 'screen', 'read_text', 'tree', 'windows',
  'window_health', 'pick_color', 'find_image', 'wait_change', 'watch', 'watch_control', 'displays', 'ping', 'until',
  'apps', 'wait', 'wait_for', 'assert_text', 'vfs', 'find_file',
])

/** 后续轮路由：纯 CU 感知/写操作/总结轮全部降到 off（上一步目标已明确，无需推理链）；混合工作区工具回到用户主档 */
export function resolveCuNextThinkLevel(
  toolCalls: Array<{ name: string; args?: Record<string, any> }>,
  thinkLevel: string,
  _explicit: boolean,
): string | null {
  if (!toolCalls.length || !toolCalls.every((c) => c.name === 'cu_desktop')) return null
  const actions = toolCalls.map((c) => String(c.args?.action || '').toLowerCase())
  if (actions.every((a) => CU_PERCEPTION_ACTIONS.has(a) || a === 'click' || a === 'type' || a === 'key' || a === 'scroll' || a === 'drag' || a === 'activate' || a === 'launch' || a === 'focus_app' || a === 'look' || a === 'vision_click' || a === 'uia' || a === 'batch' || a === 'snap' || a === 'tile' || a === 'window' || a === 'human_type' || a === 'hold_key' || a === 'glide' || a === 'macro_run' || a === 'macro_list' || a === 'macro_save' || a === 'wechat_send' || a === 'send_message' || a === 'vfs' || a === 'find_file')) {
    return thinkLevel === 'off' ? null : 'off'
  }
  return null
}

/** CU 模式尾部纪律：只在命中桌面操控意图时注入（走 appendToTail，不污染 system 前缀缓存） */
export const CU_MODE_DIRECTIVE = `【桌面操控模式 cuMode】
当前任务涉及真实电脑/软件/网页界面操作，必须遵守：
1. 英文函数名 cu_desktop 已在你的可用工具列表中，请立即直接调用它，禁止调用 ws_tool_search 搜索它；操作电脑使用内置工具 cu_desktop 即可，与「技能（Skill）」列表无关，不要在技能列表里找电脑操控能力；使用 cu_desktop 完成「启动 → 观察（tree/screenshot）→ 点击/输入 → 验证」闭环。禁止用 ws_run_command 跑 start 命令或 Write-Output 占位文本，禁止自称“编程助手没有浏览器/桌面自动化能力”。
2. 写操作（click/type/key/launch/batch 等）已默认开启 observe：执行后会自动等待画面稳定（UIA 直控仅 350ms 短候）并附最新截图，直接根据新截图决定下一步，不要每步都额外调 screenshot。screenshot 默认截取前台窗口区域，传 scope='full' 才截整个虚拟桌面。**坐标约定**：附图是缩小过的（尺寸见返回说明），按图估算位置时直接用图内像素坐标并传 relative=true（如 click(x=图内X, y=图内Y, relative=true)），缩放比与窗口偏移由系统自动换算，不要自己乘系数或加偏移。若返回“连续操作画面无变化”纠偏警告，说明坐标点空了，立即改用 tree 读取 #N 控件或 vision_click 视觉定位。
3. 给桌面聊天软件（QQ/微信/钉钉/飞书等）的联系人或群发消息时，**优先一次调用 send_message(app=软件名, match=联系人或群名, text=内容)**（微信也可直接 wechat_send），由本地状态机自动完成聚焦、登录守候、搜索、核对会话名、发送与验证，禁止拆成多轮逐步点坐标。**多条消息（如文字+表情）必须放进同一个 messages 数组一次调用发完**（wechat_send(match="联系人", messages=["你好 今天是周一","😊"])），禁止对同一联系人分多次调用（第二次会重走找人流程，慢且像退出重进）；微信为自绘界面，wechat_send 返回后任务即已完成，禁止再调 read_text/tree 反复确认；**若返回「已提交但未能复核确认」（常见于表情/图片），严禁自动重发同一条消息**，直接查看返回截图确认后汇报完成（系统另有 30 秒相同内容防重拦截）。
4. 打开并操作任何其它软件时，**优先用 focus_app(target=软件名)**：一次调用完成查找本机应用、启动/激活、等待窗口并返回控件树，替代分开调用 launch/activate/tree。默认自动复用已打开（含最小化到托盘）的实例，只有用户明确要求多开/切换账号登录时才传 new_instance=true。流程明确的连续多步操作（打开软件→等窗口/文字→填值→点按钮→保存）**必须放进一次 batch 执行，禁止拆成多轮单独调用**：batch 支持在 steps 里插入 {action:"wait", timeout_ms:500} 固定短等待，或 {action:"wait_for", text:"目标按钮文字", timeout_ms:5000} / {action:"wait_for", match:"窗口标题"} 本地条件等待（零 token，等到了自动走下一步，等不到自动中止），执行引擎会边生成边逐步执行。
5. 感知与执行自动降级（Freefall 两层架构，精度与速度优先）：focus_app/tree 能读到 ≥3 个控件时，**禁止用截图估算坐标点击**；必须优先用一次 batch 组合 uia(target="#编号", op="set_value"/"invoke") 后台直控（不移动鼠标、不抢前台焦点、不动剪贴板，几十毫秒一步），或 click/type(target="#编号")（系统会自动优先走 UIA 直控并在执行前实时重校验，失效自动刷新编号）；不要再调 screenshot 发大图，也不要重复 focus_app 同一窗口。自绘界面（UIA < 3 个控件）直接附窗口截图，用 vision_click(query="元素描述") 视觉定位点击（禁止手估坐标）。
6. 打开软件优先 launch(target=软件名)，已运行会自动激活；找不到窗口先用 windows(match=...) 或 tree 确认，同一参数失败不要连续重试。重复性多步流程（如给固定联系人发消息）成功完成后，可调 macro_save(name="语义名称", description="...") 直接保存刚执行成功的语义步骤（无需提前录制、无需传 steps），以后用 macro_run 零 token 回放。
7. 登录与人工闸门处理（**禁止看到登录界面就停下提问「您希望我如何处理」或结束回合等用户回复「继续」**）：遇到 QQ/微信等登录界面，只要账号已保存、有「登录/确认登录/自动登录」按钮或快捷登录入口，**你应当自己勾协议并点击「登录」推进——必须用一次 batch 完成，例如 steps=[{action:"click", target:"同意协议或已阅读并同意"}, {action:"wait", timeout_ms:150}, {action:"click", target:"登录"}]（target 直接传文字自动定位，无需先调 tree；若按钮显示「网络连接中/加载中」，先 until(condition=出现「登录」按钮) 等就绪再点）**。只有遇到扫码、手机确认、短信/滑块验证码、账密输入、支付密码这类必须由人完成的环节，才**立即调用 until(condition=登录成功后的目标状态（尽量带明确界面文字，如「文件传输助手」「消息列表」）, timeout_ms=60000)** 本地守候（每 600ms 检测登录窗关闭/目标文字，用户办完自动续跑，无需用户回复），禁止自己开「截图→等→再截图」循环。禁止猜测密码。若返回"人工接管暂停"（interrupted=human_takeover），立即停止抢占键鼠，告知用户已暂停并等待确认。
8. 等待类场景用 until(condition=目标状态, timeout_ms?) 一次完成：如「等出现登录成功字样」「等聊天列表出现刚发的消息」「等加载圈消失」。系统在后台持续观察并用快速决策模型判定（画面/文字无变化时零 token 纯本地守候），期间零规划轮次；**若期间出现登录/扫码/验证码等人工闸门，系统会自动进入守候：你在电脑上办完即自动续跑，不需要回复「继续」**（上限 10 分钟）。返回【轮询完成】即条件已满足直接继续，返回【轮询超时】就基于附带的最新画面换方法或询问用户，禁止自己开「截图→等→再截图」的循环。截图/observe 附图会自动带上此前 1~2 张变化帧，看到连续画面变化（加载/动画/跳转）时直接据此判断，不要为「看动画过程」重复截图。
9. 速度与完成纪律：工具调用轮只输出工具调用，禁止只输出「让我先查看…/接下来我需要…」等计划性旁白就结束回合——必须持续调用工具直到用户要求的最终结果（如消息已发出）达成；点击搜索框/输入框后若弹出下拉候选，直接 type 目标名称并回车/点击候选，不要停在搜索界面。面对任何新软件的多步操作，**优先用一次带「兜底+断言」的通用 batch 计划完成**，而不是每步回来问模型：步骤可带 fallback（如 {action:"click", target:"搜索", fallback:{action:"key", ctrl:true, keys:"f"}} 点击失败自动按快捷键），写操作前用 {action:"assert_text", text:"目标名"} 本地核对界面状态（不符自动中止防误操作），搜索选人用 click(target="名称", fallback={action:"key", keys:"{ENTER}"})。能一步到位的（focus_app / send_message / wechat_send / until）绝不拆成多步。
10. 发本机文件与防谎报铁律：① 不知道完整路径时先调 cu_desktop(action="find_file", query="文件名") 在桌面/下载目录查真实绝对路径，严禁自己编造路径；② 打开并确认目标聊天会话标题正确、底部输入框已聚焦后，用 key(keys="ctrl+v", files=["真实绝对路径..."]) 粘贴文件（也可和 key(keys="enter") 放进一次 batch，但若软件粘贴文件会弹确认框，先粘贴看画面再回车）；③ 工具返回「文件已入剪贴板」只代表按键已发出、**不代表已发送**——必须亲眼看最新画面消息区出现了该文件的文件卡片/气泡才能汇报已发送；文件还在输入框里或弹确认框就继续点发送/回车。重要路径与关键进度可写进 cu_desktop(action="vfs", op="append", path="notes.md") 防忘。`
