// chat.ts 拆分出的上下文尾注、消息整理、思考档上限与并行工具批次判定。
import { SUBAGENT_POLICY } from './turnPolicy.js'
import { needConfirmWrite, permMode } from './permissions.js'
import { repairDanglingToolCalls } from './longtask.js'
import type { Cfg } from './chatShared.js'

export const PARALLEL_READ_TOOLS = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_read_media', 'ws_grep', 'ws_glob',
  'ws_symbols', 'ws_find', 'ws_definition', 'ws_references', 'ws_diagnostics',
  'ws_tool_search', 'ws_task_output', 'ws_task_list', 'ws_usage',
  'web_search', 'agent_search', 'read_url', 'search_knowledge', 'ws_sheet_query', 'ws_pdf_page', 'weather', 'unit_convert', 'translate', 'ip_lookup', 'whois', 'market', 'deep_research',
])
/** 用户是否明确要求可视化（对齐 main.py _wants_visual 的口径，含交互演示卡片） */
export function wantsVisual(text: string): boolean {
  const s = String(text || '')
  // 图表/chart/graph/plot 等数据可视化词必须命中，否则 show_widget 会被误拦且给「直接用文字讲」的错误引导
  return /(画图|画个图|流程图|图解|画图说明|画一张|画个示意|可视化|出图|绘制|画出来|图表|柱状|折线|饼图|雷达图|热力图|趋势图|直方图|示意图|卡片|交互|可点击|可操作|演示|动画|动效|状态切换|界面效果|组件|widget|svg|draw|diagram|chart|graph|plot|interactive|card|demo)/i.test(s)
}

/**
 * 把易变上下文（目录树 / 工程画像 / repo map）拼到最后一条用户消息尾部。
 * 不放系统消息：系统提示 + 工具 schema 是整条请求里最该稳定的前缀，前缀变一个字，
 * 运营商的提示缓存就整段失效。放尾部则只重发末尾这一小段。
 */
export function appendToTail(messages: any[], text: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (Array.isArray(m.content)) {
      m.content = [...m.content, { type: 'text', text: `\n\n${text}` }]
    } else {
      m.content = `${m.content || ''}\n\n${text}`
    }
    return
  }
  messages.push({ role: 'user', content: text })
}

/** 工具循环内部追加新尾注：若末尾是 tool/assistant 消息则新增一条 user（不回改前面的历史 user 击穿缓存），
 *  协议转换层会把连续 user 合并并保证 tool_result 在前，OpenAI/Anthropic 均合法。 */
export function appendLoopTail(messages: any[], text: string): void {
  const last = messages[messages.length - 1]
  if (last?.role === 'user') {
    if (typeof last.content === 'string') last.content = `${last.content}\n\n${text}`
    else if (Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text: `\n\n${text}` }]
    else last.content = text
  } else {
    messages.push({ role: 'user', content: text })
  }
}

export function foldStaleHistoryImages(valid: any[], keepLast: number): void {
  const idxs: number[] = []
  for (let i = 0; i < valid.length; i++) {
    const c = valid[i]?.content
    if (Array.isArray(c) && c.some((p: any) => p && p.type === 'image_url')) idxs.push(i)
  }
  if (idxs.length <= keepLast) return
  const keep = new Set(idxs.slice(-keepLast))
  for (const i of idxs) {
    if (keep.has(i)) continue
    const c = valid[i].content as any[]
    const n = c.filter((p: any) => p && p.type === 'image_url').length
    if (!n) continue
    valid[i].content = [
      ...c.filter((p: any) => p && p.type !== 'image_url'),
      { type: 'text', text: `【这条消息里原有 ${n} 张图片，为节省传输已从历史中折叠；当前问题与那些图片强相关时请让用户重新发一下。】` },
    ]
  }
}

/** 当前模型不支持看图时的剥图兜底：图片部件全部换成文字占位，纯文本模型照常回答。
 *  与 foldStaleHistoryImages 不同——这是「模型看不见」而非「为省流量」，占位里明说原因与出路。 */
export function stripImagesForBlindModel(valid: any[], model: string): void {
  for (const m of valid) {
    const c = m?.content
    if (!Array.isArray(c)) continue
    const n = c.filter((p: any) => p && p.type === 'image_url').length
    if (!n) continue
    m.content = [
      { type: 'text', text: `【图片已省略】这条消息包含 ${n} 张图片，但当前模型 ${model} 不支持图片识别，已省略。请基于文字部分继续；如必须看图，让用户换支持视觉的模型后重新发送。` },
      ...c.filter((p: any) => p && p.type !== 'image_url'),
    ]
  }
}

export const THINKING_KEYS = ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget']

// 纯模型模式（对齐 GPT Skydive 自主路线）：剥离脚本技能与条件状态机工具后的最小软件无关提示
export const CU_FREE_SKYDIVE_HINT = `【纯模型自主操控】你直接看最新画面用基础动作自主完成，不用预设技能模板。对陌生软件和界面也按同一套观察→小段执行→看图核对循环推进。
【节奏与 batch 段原则】① 调 cu_desktop 的工具轮 content 留空、只发工具调用，不写过程旁白；任务彻底完成后的最终回复才写结论（看具体内容类请求直接给看到的结果）。② 任务开始已附当前屏幕起始画面，动作与 batch 返回也已附最新画面，禁止再调 screenshot；起始帧或动作附图里目标已可见就直接执行动作或 batch，禁止先调 tree 试探或连续调 wait 空等（明确在等界面加载时才调一次 wait）。③ 鼓励用 batch 一次提交「同一张当前截图里位置已确定、不会中途换窗口坐标系」的连续动作段（通常 2~6 步，如 点输入框→type(clear:true)→key enter），本地会边生成边连跑并在段尾统一回一张最新画面。④ 「打开新窗口/新页面/新面板」的跳转点击只能作为 batch 的最后一步（点后本段结束看新窗口画面）；绝不要把还没出现的界面里的按钮坐标猜出来写进同一批——本地护栏检测到前台窗口切换会立即取消后续步骤。只有下一步必须先看到新截图才能定位置时，才单发一个动作。
【段内检查点】跳转新窗口/新标题的步骤可在该步加可选字段 expect:"窗口标题应包含的关键词"（如 {"action":"click","x":120,"y":200,"relative":true,"expect":"朋友圈"}），本地毫秒级核对窗口标题，不符立即停段并取消后续坐标步骤；同窗口内普通输入/按键不用写 expect。batch.steps 里也可放 {"action":"wait_for","text":"要出现的文字","timeout_ms":4000}、{"action":"assert_text","text":"必须存在的文字"} 检查点（自绘界面 wait_for 读不到文字时会正常暂停交回画面看图，不是报错）。多步 batch 返回若附「过程胶片拼图」（格号 1→N 是中间各步之后的样子），用它理解先后过程；点击坐标一律按最后那张当前单窗口原图估，严禁按拼接图估坐标。
【坐标与点击】按最新附图的图内像素填 click(x,y) 并传 relative=true（按图内左上角为(0,0)，不要按物理分辨率或其它图估算）。大而清晰、间距明确的文字项/列表项/按钮直接按当前图坐标 click 直点；文字小密或怕点串用 click(target="精确文字")；无文字小图标或自绘窄栏图标优先一次 vision_click(query="外观特征+所在位置")。特别注意：计算器数字键盘、拨号键盘、规则小方格矩阵这类密集小按钮极易目测错一列——不要按手估坐标连成串点，优先 click(target="数字/按钮名") 走 UIA 按名点击（如 target="2" 或 "+"）或直接键盘 type/key 输入运算符与数字；目标窗口太窄太小导致内容显示不全时，先 window(op="maximize") 最大化再操作。起始帧或 focus_app 结果已是目标窗口在前台就直接操作，不要重复 focus_app。
【目标边界与防漂移】先核对每次返回的「当前窗口」与附图属于原目标的哪一步。「打开编辑/发表页」≠添加图片/附件；「编辑/撰写/填写文案」≠「发表/发送」：用户没明确要求发表、发布或发送时，把内容填进编辑区域并在最新截图里核对到即算完成，绝不擅自点「发表/发布/发送」按钮。type 的 enter:true 只用于确定「回车即发送」的聊天输入框，文案编辑器/表单里不要传 enter:true（回车可能只是换行）。若弹出非预期窗口或系统对话框，优先 key Esc 或 click(target="取消") 退出；任务复杂步骤多时可用 vfs(op="append", path="notes.md", content="已确认的入口/子目标进度") 记一句笔记防遗忘。发消息前核对会话标题、发后看气泡，已发勿重发；未确认就如实说未确认。`

export function explicitSendReminder(userText: string): string {
  const t = String(userText || '').trim()
  if (!t) return ''
  if (/(不要|别|禁止)(发送|发|重发)|有没有发|是否已发|是否发送|有没有收到|查一下.*发|检查.*是否/.test(t)) return ''
  if (!/(发送|发给|发到|发条|发一条|发个|重发|再发|发表|发布|发朋友圈|发.{0,3}朋友圈|发.{0,2}动态|发.{0,2}微博|发.{0,2}作品)/.test(t)) return ''
  return '【本轮是用户新的发送请求】用户这一轮明确命令执行发送/发表（含发朋友圈、发表动态等）：历史或画面里相同内容的旧气泡/旧动态只是之前回合的发送记录，不代表本轮已完成。请按最新画面正常定位目标、补齐前置条件（如发表所需图片素材）并实际发送一次或发表成功，在最新画面核验到结果后再汇报；只填好编辑框不算完成。只有用户明确说「不要发/只是检查是否已发」时才可不发送。'
}

export function computeReportedTps(opts: { textTokens: number; textDecodeMs: number; totalTokens: number; totalGenMs: number }): number {
  if (opts.textTokens > 0 && opts.textDecodeMs >= 50) return Number((opts.textTokens / (opts.textDecodeMs / 1000)).toFixed(1))
  if (opts.totalTokens > 0 && opts.totalGenMs > 0) return Number((opts.totalTokens / (opts.totalGenMs / 1000)).toFixed(1))
  return 0
}

export function formatCuTakeoverPauseText(result: { window_line?: unknown } | null | undefined, fallbackWindowLine = ''): string {
  const wTitle = (/「([^」]+)」/.exec(String(result?.window_line || fallbackWindowLine || ''))?.[1] || '当前窗口').slice(0, 30)
  return `已在「${wTitle}」处暂停（检测到你手动操作了鼠标或键盘，已自动让出控制权）。已完成的步骤不会重做，处理好后回复「继续」即可接着执行。`
}

export function freeCuToolResultText(result: { summary?: unknown; for_model?: unknown }): string {
  const summary = String(result.summary || '').trim()
  const detail = String(result.for_model || '').trim()
  const combined = detail ? (summary && !detail.includes(summary) ? `${summary}：${detail}` : detail) : summary
  return combined.slice(0, 900)
}

export function buildToolImagesText(images: Array<{ path?: string; coord?: string }>, cuMode = false): string {
  const lines = images.map((img, i) => {
    const tag = `图${i + 1}${i === images.length - 1 ? '（当前最新帧）' : ''}`
    const coord = img.coord || '图内像素坐标以本图左上角为(0,0)，按本图估坐标点击时传 relative=true'
    return `${tag}：${coord}`
  })
  const tail = cuMode
    ? '请直接据此决定下一步；已附当前画面的工具轮不要再重复调 screenshot。'
    : '请结合这些图片继续回答或操作。'
  return `【工具图片结果】本轮共 ${images.length} 张工具画面，下面图片与下列图号一一对应：\n${lines.join('\n')}\n${tail}`
}

export const CU_FREE_EXCLUDE_ACTIONS = new Set(['wechat_send', 'send_message', 'until', 'wait_for', 'assert_text'])
export function filterFreeModeCuTool(t: any, modelCanViewImages: boolean): any {
  if (t?.function?.name !== 'cu_desktop') return t
  const drop = new Set([...CU_FREE_EXCLUDE_ACTIONS, ...(modelCanViewImages ? ['tree'] : [])])
  const props = { ...(t.function.parameters?.properties || {}) }
  if (Array.isArray(props.action?.enum)) {
    const enumList = props.action.enum.filter((a: string) => !drop.has(a))
    props.action = {
      ...props.action,
      enum: enumList,
      description: `focus_app=聚焦应用；click/type/key/scroll=基础键鼠（密集小键盘/小按钮矩阵优先 click(target="按钮名") 或键盘输入）；window(op="maximize")=最大化当前窗口；vision_click=视觉定位；batch=同一张图内确定动作的连续执行段（steps 内支持 wait_for/assert_text 检查点）；vfs=读写任务笔记 notes.md（长任务记进度/入口线索）；find_file=本地查文件路径。已附画面时直接看图操作。可选：${enumList.join('/')}`,
    }
  }
  props.steps = {
    ...(props.steps || {}),
    type: 'array',
    description: 'batch 步骤数组（建议 2~6 步，只装当前截图上位置已确定的动作；打开新窗口/新界面的点击放最后一步，勿把新界面里未见按钮的坐标写进来）。步骤示例：{"action":"click","x":120,"y":340,"relative":true}、{"action":"click","x":300,"y":50,"relative":true,"expect":"窗口标题关键词"}、{"action":"type","text":"正文","clear":true}、{"action":"wait_for","text":"目标文字","timeout_ms":4000}、{"action":"assert_text","text":"校验文字"}。可选 expect 填本步后前台窗口标题应包含的关键词，不符即停段；任一步失败、检查点未过或窗口切换也会自动停止后续并附最新画面与过程胶片图。',
  }
  return {
    ...t,
    function: {
      ...t.function,
      description: '纯模型桌面自主操控原语：focus_app 聚焦应用；click/type/key/scroll 基础动作；batch 本地连续执行同一画面内确定的一段动作（含 wait_for/assert_text 检查点），遇到窗口切换或检查点暂停自动回图；vfs 记任务笔记 notes.md；vision_click 视觉定位兜底。动作默认附最新画面，禁止重复 screenshot。用户只说编辑/填写时不要点发表或发送。',
      parameters: { ...t.function.parameters, properties: props },
    },
  }
}

// 内部思考档位路由（对齐 Kimi Code 的 secondary_model / WorkBuddy 的子代理 effort）：
// 非 CU 工具循环不暗改用户思考档（已取消「只读消化轮自动降 low」：DeepSeek low 仍会思考上万字，反而撞 12k 思考闸）。
// 推理硬闸：reasoning 累计字符超过此值仍未吐出正文 → 掐断本次流、降档续答。
// 高思考模型（Hy4-flash high 实测烧 2900+ token / 245s 仍空正文）会把输出额度全花在思考上，
// 靠上游自己收尾太慢；这里在客户端提前截断，省时间也省 token。
export const REASONING_HARD_CAP = 48_000
// 思考硬闸只作防失控保险丝：DeepSeek low/medium 实测常态思考可达 1.5 万~3 万字符，旧 12k 会把正常思考中途掐掉重烧一遍。
// low/medium 默认 48k 字符才触发纯失控兜底，high/xhigh 保持 8 万/16 万，persistent 走策略层无限/自定义；body.reasoning_hard_cap 仍可显式覆盖。
export const REASONING_CAP_BY_LEVEL: Record<string, number> = {
  auto: 48_000, off: 48_000, low: 48_000, medium: 48_000, high: 80_000, xhigh: 160_000,
}
export function reasoningCapForLevel(level: string): number {
  return REASONING_CAP_BY_LEVEL[level] ?? REASONING_HARD_CAP
}
// 空正文重试提示合入末尾已有 user 消息（避免 user→user 连续两条破坏严格角色交替，或 tool 后直接悬空 assistant）
export function appendUserHintPreservingRoles(messages: any[], hint: string): void {
  const last = messages[messages.length - 1]
  if (last && last.role === 'user') {
    if (typeof last.content === 'string') last.content = `${last.content}\n\n${hint}`
    else if (Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text: hint }]
    else last.content = hint
  } else {
    messages.push({ role: 'user', content: hint })
  }
}
// 学习到的上游 max_tokens 上限（按 运营商|模型 记忆）：高/超高/持续档会把输出上限抬高到能容纳思考预算，
// 若上游 400 报上限更低，自适配后记住该上限，后续轮次不再每轮先撞一次 400。
export const LEARNED_MAX_TOKENS = new Map<string, number>()
export const TOOL_CHOICE_NONE_UNSUPPORTED = new Set<string>()
export function _resetLearnedMaxTokensForTest(): void {
  LEARNED_MAX_TOKENS.clear()
  TOOL_CHOICE_NONE_UNSUPPORTED.clear()
}

// —— 跨轮完整工具上下文工具函数 ——
export function textOfAny(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => p?.type === 'text' ? String(p.text || '') : p?.type === 'image_url' ? '[图片]' : '').filter(Boolean).join('\n')
  return c == null ? '' : String(c)
}
export function isInternalContextUser(m: any): boolean {
  if (m?.role !== 'user') return false
  const t = textOfAny(m).trim()
  if (Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'text' && String(p.text || '').startsWith('【工具图片结果】'))) return true
  return t.startsWith('【工具图片结果】') || t.startsWith('（系统提示：') || t.startsWith('【轮内上下文交接摘要') || t.startsWith('【单轮上下文自动收缩') || t.startsWith('【手动压缩前情提要') || t.startsWith('【前情提要（') || t.startsWith('【前情提要】') || t.startsWith('【用户在本轮进行中补充】')
}
/** 按真实用户回合切组：一个真实 user 消息起到下一个真实 user 之前的所有 assistant.tool_calls / tool / 工具图片 都属于同一组 */
export function groupByRealUserTurns(msgs: any[]): any[][] {
  const groups: any[][] = []
  for (const m of msgs || []) {
    if (m?.role === 'system') continue
    const newTurn = !groups.length || (m?.role === 'user' && !isInternalContextUser(m))
    if (newTurn) groups.push([m])
    else groups[groups.length - 1]!.push(m)
  }
  return groups
}
/** 用服务端上一轮持久化的完整工具历史做基底，校验与客户端 user 序列一致后接上新增 user 消息；用户删改历史时回落客户端重建 */
export function stableUserTextForMatch(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c.trim()
  if (Array.isArray(c)) {
    return c.map((p: any) => String(p?.text || ''))
      .filter((t) => t && !t.startsWith('【这条消息里原有') && t.trim() !== '[图片]')
      .join('\n').trim()
  }
  return ''
}
export function mergePersistedWithClient(persisted: any[] | null, valid: any[]): any[] | null {
  if (!Array.isArray(persisted) || !persisted.length) return null
  // 深拷贝 content 数组/块，避免后续折叠函数修改持久化缓存引用
  const base = repairDanglingToolCalls(persisted.filter((m) => m && m.role && m.role !== 'system').map((m) => ({
    ...m,
    content: Array.isArray(m.content) ? m.content.map((p: any) => ({ ...p })) : m.content,
  })))
  const baseUserMsgs = base.filter((m) => m.role === 'user' && !isInternalContextUser(m))
  const validUserMsgs = valid.filter((m) => m.role === 'user' && !isInternalContextUser(m))
  if (!validUserMsgs.length || baseUserMsgs.length !== validUserMsgs.length - 1) return null
  for (let i = 0; i < baseUserMsgs.length; i++) {
    const pv = stableUserTextForMatch(baseUserMsgs[i]).replace(/\s+/g, ' ')
    const cv = stableUserTextForMatch(validUserMsgs[i]).replace(/\s+/g, ' ')
    if (!cv || !pv.startsWith(cv.slice(0, Math.min(160, cv.length)))) return null
  }
  const lastUserPos = valid.map((m, i) => (m.role === 'user' && !isInternalContextUser(m)) ? i : -1).filter((i) => i >= 0).pop()!
  const newItems = valid.slice(lastUserPos).map((m) => ({ role: m.role, content: m.content }))
  const out = [...base, ...newItems]
  return repairDanglingToolCalls(out)
}
export function fitTurnGroupsToBudget(historyMsgs: any[], budgetTokens: number, measure: (m: any) => number): { kept: any[]; dropped: any[] } {
  const groups = groupByRealUserTurns(historyMsgs)
  if (!groups.length) return { kept: [], dropped: [] }
  let startIdx = groups.length - 1
  let acc = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    const gt = groups[i]!.reduce((n, m) => n + measure(m), 0)
    // 严格连续后缀：一旦加入这一组会超预算且已有一组保底，立即停止向更早组扩展，绝不跳组拼接
    if (i < groups.length - 1 && acc + gt > budgetTokens) break
    acc += gt
    startIdx = i
  }
  const kept = groups.slice(startIdx).flat()
  const dropped = groups.slice(0, startIdx).flat()
  return { kept, dropped }
}
export function canParallelToolWrites(cfg: Cfg): boolean {
  return !needConfirmWrite(permMode(cfg))
}
export function independentToolBatch(toolCalls: any[], cfg: Cfg): boolean {
  if (toolCalls.length <= 1 || toolCalls.length > 8) return false
  if (toolCalls.every((c) => PARALLEL_READ_TOOLS.has(c.name))) return true
  // Codex 式并行只读委派：同一批多个 explore/review/plan 子代理互不写盘，可并行跑完再汇总
  const isRoAgent = (c: any) => c.name === 'ws_agent' && !c.args?.resume && ['explore', 'review', 'plan'].includes(String(c.args?.kind || c.args?.role || 'explore'))
  if (toolCalls.some((c) => c.name === 'ws_agent') && toolCalls.length <= SUBAGENT_POLICY.parallelReadOnlyMax && toolCalls.every((c) => PARALLEL_READ_TOOLS.has(c.name) || isRoAgent(c))) return true
  if (!canParallelToolWrites(cfg)) return false
  const normP = (raw: string) => raw.replace(/\\/g, '/').split('/').reduce((parts: string[], seg) => {
    if (!seg || seg === '.') return parts
    if (seg === '..') { if (parts.length && parts[parts.length - 1] !== '..') parts.pop(); else parts.push('..'); return parts }
    parts.push(seg)
    return parts
  }, []).join('/').toLowerCase()
  const writePaths: string[] = []
  const readPaths = new Set<string>()
  for (const c of toolCalls) {
    if (c.name === 'ws_read_file' && c.args?.path) readPaths.add(normP(String(c.args.path)))
    if (PARALLEL_READ_TOOLS.has(c.name)) continue
    if (c.name !== 'ws_write_file' && c.name !== 'ws_edit_file') return false
    const p = c.args?.path ? normP(String(c.args.path)) : ''
    if (!p || writePaths.includes(p)) return false
    writePaths.push(p)
  }
  // 同批不允许对同一路径既读又写（防止读到并发未写完的中间态）
  if (writePaths.some((p) => readPaths.has(p))) return false
  return writePaths.length > 0
}
