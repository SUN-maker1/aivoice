// 任务「行动节奏」轻量分类：只决定首轮怎么起步、一次写多大、何时调工具验证，绝不修改用户 thinkLevel。
// 结果经 chat.ts 的 volParts 在每轮开始时一次性 appendToTail 注入，随后整轮固定，不打断 system 前缀缓存。

export type TaskRhythmKind = 'single-shot' | 'quick-edit' | 'visual' | 'engineering' | 'reasoning' | null

export const EXPLICIT_FULL_FILE_RE = /一次性(?:给我|写完|生成|输出|做完)|直接给(?:出|我)?完整|完整文件|不要拆|别拆|一次写完|(?:整个|全文|整份|整体)(?:重新生成|重写|重做)|全部重写|全量重写|full\s*rewrite/i
const EXPLICIT_SINGLE_RE = EXPLICIT_FULL_FILE_RE

export function wantsExplicitFullFile(text: string): boolean {
  return EXPLICIT_FULL_FILE_RE.test(String(text || ''))
}
const READ_ONLY_QA_RE = /只回答|只列|只描述|仅回答|不要修改|不要改|不要动|不改任何|无需修改/i
const EXPLICIT_WRITE_RE = /改成|改为|改名为|新增|新建|写入|修复|实现|创建一个|写一个|生成/i
const QUICK_EDIT_RE = /把[\s\S]{1,60}?(?:改(?:成|为)|(?<!替)换(?:成|为)(?!什么)|调成|改名(?:为|成))|改一下|改个|微调|调一下|(?:修改|调整).{1,14}(?:参数|数值|颜色|字号|大小|透明度|位置|文案|文字|配置)/i
const VISUAL_RE = /网页|网站|web\s*页|页面|前端|html|动画|3d|three\.?js|webgl|canvas|shader|可视化|特效|渲染|游戏|海报|图表|仪表盘|ui\s*界面|界面设计|拆解图|爆炸图|三维|立体(?:模型|场景|效果|图)|交互模型/i
const ALGO_RE = /算法题|leetcode|力扣|动态规划|回溯算法|数学(?:题|证明|推导)?|证明题|复杂度分析|证明.{0,10}(?:定理|公式|成立)|编程题|算法设计/i
const ENGINEERING_RE = /重构|跨文件|新增功能|新功能|接口|联调|报错|编译失败|测试失败|修\s*bug|修bug|调试|构建失败|单元测试|加(?:一个|个)?功能|实现.{1,12}(?:功能|模块|接口|服务)/i
const CODE_HINT_RE = /\bcode\b|代码|函数|组件|脚本|python|typescript|javascript|\brust\b|\bgolang\b|\bjava\b|c\+\+|react|vue/i

export function classifyTaskRhythm(userText: string, hasWorkspace: boolean): TaskRhythmKind {
  const t = String(userText || '').trim()
  if (!t) return null
  const isVisual = VISUAL_RE.test(t) && !/不写|不用写代码/.test(t)
  // 网页/动画即使要求「一次给完整文件、不要拆模块」，也仍按视觉任务走（看图验收/防过曝与构图问题）；
  // single-shot 只约束非视觉代码的直出方式，绝不能把视觉自检与视觉门禁绕开。
  if (EXPLICIT_SINGLE_RE.test(t) && !isVisual) return 'single-shot'
  // 纯问答/只读核对（「是什么/只回答/不要改」且无明确写指令）不注入任何写代码节奏卡
  if ((READ_ONLY_QA_RE.test(t) || /[？?]/.test(t)) && !EXPLICIT_WRITE_RE.test(t)) return null
  if (QUICK_EDIT_RE.test(t) && (hasWorkspace || VISUAL_RE.test(t) || CODE_HINT_RE.test(t))) return 'quick-edit'
  if (ALGO_RE.test(t)) return 'reasoning'
  if (isVisual) return 'visual'
  if (hasWorkspace && (ENGINEERING_RE.test(t) || CODE_HINT_RE.test(t))) return 'engineering'
  if (ENGINEERING_RE.test(t)) return 'engineering'
  return null
}

/** 结合本会话最近几条用户消息解析节奏：「继续…」类短追问本身缺视觉关键词时，回退到最近一条能识别的任务文本，避免绕过看图门禁或把视觉任务掉回 30 轮。 */
export function resolveContextTaskRhythm(userText: string, recentPriorUserTexts: readonly string[], hasWorkspace: boolean): TaskRhythmKind {
  const direct = classifyTaskRhythm(userText, hasWorkspace)
  if (direct) return direct
  for (const prior of recentPriorUserTexts) {
    const pk = classifyTaskRhythm(prior, hasWorkspace)
    if (pk) return pk
  }
  return null
}

/** persistent 长任务提示（忠实提炼 Codex models.json persistent_instructions 的核心原则，剔除 Codex 专有工具名，不改用户思考档）。 */
export function persistentRhythmCard(kind: TaskRhythmKind): string {
  const tail = kind === 'visual'
    ? '视觉/网页改动每一组落盘后都必须用 ws_browser screenshot（或带 js 一次改状态再截图）亲眼看图复检，最后修改未复检就绝不准交总结。'
    : '每一组代码/文件改动落盘后都跑最小可验证命令确认结果，再推进下一项。'
  return [
    '【Persistent mode instructions · 持续模式（对齐 Codex persistent 语义）】从现在起本会话处于持续模式，直到用户明确停止、取消或改向。',
    '1. 目标与主动性：主动预判并完成对用户底层目标有用的后续工作，不把第一个「还行」的结果当终点；部分进展、遇到障碍或收益递减都不是停手理由，换方法排查与验证。不做无意义、偏离目标或用户明确禁止的改动。',
    `2. 执行与验证：${tail}需要查看当前时间可调用 current_time 工具。长操作跟进到底，不把中间结果或不变的状态当成完成。`,
    '3. 结束前自问（关键）：在准备结束回合前问自己——「如果用户只回复一句 keep going（继续），我下一步会做什么？」只要那件有意义的事仍在任务范围内且能完成、改进或验证结果，现在就当场做完并重新评估，绝不把「回继续 / 你发个继续我再做」推给用户。',
    '4. 最终正文即终局：发出最终回答正文会立即结束整个回合。只要还有未完成的活跃目标或有价值的后续工作，就不要只用正文汇报进度结束回合——用简短过程说明同步里程碑后立刻继续调用工具。只有当你已完成并验证了用户的全部活跃目标、或遇到必须由用户本人介入的外部条件（人工登录/关键方向拍板）、或额度耗尽时，才可输出最终交付说明。用户的新补充请求视为叠加任务，除非其明确改向或叫停。',
  ].join('\n')
}

export function taskRhythmCard(userText: string, hasWorkspace: boolean, kindOverride?: TaskRhythmKind): string | null {
  const kind = kindOverride !== undefined ? kindOverride : classifyTaskRhythm(userText, hasWorkspace)
  if (!kind) return null
  switch (kind) {
    case 'visual':
      return '【本轮执行节奏 · 视觉骨架优先】本轮是视觉/网页/动画创作：第 1 轮把整体构图机位、主体比例位置、光影色彩基调与模块结构想清楚，尽快写出能完整跑起来、材质基调到位的最小骨架（用户指定新建目录就放新目录；默认大场景可拆成主 HTML + 少量本地 JS 模块分别写，单文件大小以单次输出能完整闭合 JSON 为准；若用户明确要求一次性写完整文件、集中在一个文件里或不要拆模块，尊重其单文件/完整文件结构要求直接写完整，但仍必须截图看图验证；用户明说不看现有文件就直接写新文件、不探查旧工程，也不要花轮次读 vendor 第三方库源码猜版本）。落盘后用 ws_preview 打开并用 ws_browser screenshot 亲眼看图（截图会自动等待常见加载层淡出并重载最新代码），重点检查：主体完整入镜且构图突出、曝光不过曝洗平也不死黑、材质清晰有层次、所有文字对比度足够且不被边缘裁切。用 2～4 轮有重点的修改提升画面质感，改完就截图对比；动画随时间变化时固定到同一时刻再对比截图，不要拿不同时刻的画面互调参数（ws_browser 可直接用 action=screenshot 带 js 参数先固定状态再截图，或 action=eval 带 screenshot:true 一次拿图，不必拆成两轮）。效率要求：同文件多处小改合并进一个 ws_edit_file 的 edits 数组一次提交，不同文件独立修改在同一轮并行发起多个 tool_calls，别一轮只改一两行把步数耗尽；新大模块按内聚功能分文件写，避免为追加代码把一轮拆成五六次小追加。已存在的大文件（或本轮已写过的整页骨架）后续修改一律用 ws_edit_file 合并 edits 局部精修，禁止每轮 ws_write_file 整文件重发全文（除非用户明确要求全文重写）。RGB 像素均值只用于排查黑屏，不算看图验收。已定位的明确问题当场改完并复检，不要只列问题说「回继续」把收尾推给用户。'
    case 'engineering':
      return '【本轮执行节奏 · 工程迭代】本轮是工程代码任务：先读关键接口契约再动手（用户明确禁止读文件时遵其要求），按模块分文件落地，避免单条超大写入 JSON 被输出上限截断；写完运行针对性测试/构建获取真实反馈再继续。已定位明确改法的 bug 当场修到验证通过，不要仅输出方案后让用户「回继续」。'
    case 'quick-edit':
      return '【本轮执行节奏 · 精准小改】本轮是局部小修改：用最少工具定位目标后直接精确修改目标处，不做无关重构或大范围探索；改完做一次必要核对即可收尾，不需要先输出长篇设计推演。'
    case 'single-shot':
      return '【本轮执行节奏 · 完整交付】用户明确要求一次性给完整内容：尊重其要求，思考后直接给出完整、闭合的代码或回答，不刻意拆碎对话步骤；若单次写入文件很大，仍要确保工具参数 JSON 在输出预算内完整闭合，必要时按模块分少量文件写。'
    case 'reasoning':
      return '【本轮执行节奏 · 逻辑推演】本轮是算法/逻辑推演：可以充分思考后直接给出完整推理与最终答案，不需要为了调用工具而调用工具；附代码解答时保证逻辑完整自洽。'
  }
}

export interface VisualGateInput {
  kind: TaskRhythmKind
  enabled: boolean
  lastWriteTs: number
  lastVisualVerifyTs: number
  previewUsed: boolean
  screenshotCount: number
  pageErrors?: string[]
  pageErrorTs?: number
  text?: string
  nudgesUsed: number
  maxNudges?: number
}

/** 视觉证据门禁：机器核对「改后有没有重新看图、页面还有没有报错、有没有留未复检尾巴」，不靠模型自觉；最多拦 maxNudges 次防死循环。 */
export function visualEvidenceGateCheck(inp: VisualGateInput): { block: boolean; reason: string; tip: string } {
  const none = { block: false, reason: '', tip: '' }
  if (!inp.enabled || inp.kind !== 'visual') return none
  if (inp.nudgesUsed >= (inp.maxNudges ?? 2)) return none
  if (inp.text && /未复检|尚未复检|未截图复检|没来得及.{0,8}(?:截图|复检|验证)|受(?:工具)?轮数上限.{0,20}没/.test(inp.text)) {
    return {
      block: true,
      reason: 'visual_unfinished_claim',
      tip: '（系统拦截收尾）你提到了「还没复检 / 受轮数影响没验证」——只要工具还没被禁用，现在就可以调用工具完成它。请立即 ws_browser screenshot 复检当前已落盘的页面（如之前有次部分编辑未生效，可对照返回的清单只补发未生效那几段再截图），确认画面正常后按「已完成」直接交付，正文不要再写「未完成/回继续」；只有确实超出能力的问题才如实简短说明。',
    }
  }
  const errs = (inp.pageErrors || []).filter(Boolean).slice(0, 5)
  if (errs.length && Number(inp.pageErrorTs || 0) >= inp.lastWriteTs) {
    return {
      block: true,
      reason: 'visual_page_errors',
      tip: `（系统拦截收尾 · 页面仍有运行报错）最近一次检查页面时捕获到未修复的运行错误：${errs.join(' | ')}。请先用 ws_edit_file 修复这些报错，再调 ws_browser action=screenshot 复检确认报错消失、画面正常后再交付。`,
    }
  }
  if (inp.lastWriteTs > 0 && inp.lastVisualVerifyTs < inp.lastWriteTs) {
    return {
      block: true,
      reason: inp.screenshotCount > 0 ? 'visual_stale_screenshot' : 'visual_no_screenshot',
      tip: `（系统拦截收尾 · 缺少改后画面证据）你修改了网页/动画代码，但最后一次修改之后还没有看到真实截图。现在请直接调用 ws_browser action=screenshot 查看最新画面（会自动重载最新文件，无需反复 ws_preview；若要先固定时刻/状态可直接在该调用里带上 js 参数一次完成），亲眼检查几何构图、材质光影、文字是否重叠/裁切、画面是否全黑；若有明显问题用 ws_edit_file 修后再截一张确认。注意：RGB 像素均值/非黑占比只用于排查黑屏，不能替代看图验收。`,
    }
  }
  if (inp.previewUsed && inp.screenshotCount === 0) {
    return {
      block: true,
      reason: 'visual_no_screenshot',
      tip: '（系统拦截收尾 · 未看过渲染画面）页面已经打开预览，但你还没有拿到一张渲染截图。请调用 ws_browser action=screenshot 亲眼看图检查画面效果后再交付（不要只看 DOM 文本或像素均值）。',
    }
  }
  return none
}
