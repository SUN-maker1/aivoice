/** 工具活动标签本地化。
 *
 *  后端 tools.ts / chat.ts 生成的 summary 是中文固定句式（如「已列出 工作区根目录（1 项）」
 *  「已搜索 foo（3 处，已截断）」「命令失败：npm test（退出码 1）」）。这些是固定 UI 文案，
 *  需要跟随界面语言；其中夹带的路径 / 命令 / 关键词 / 文件名等模型数据原样保留。
 *
 *  中文界面原样拆成「动作 / 目标 / 尾部说明」（尾部由调用方用 localizeMetaZh 处理），
 *  英文界面按句式翻译。注意：必须先按原始全角括号拆句，再做本地化——之前的实现先把
 *  全角括号替换成半角再拆句，导致「工作区根目录 (1 项)」整段当成了目标，漏翻。 */
import { lang } from './i18n'

export type ToolLabelParts = { verb: string; target: string; tail: string }

const ACT_PREFIXES = [
  '已查看',
  '已读取网页',
  '已读取图片',
  '已创建提醒',
  '任务清单已更新',
  '已读取',
  '已写入',
  '已修改',
  '已编辑',
  '已列出',
  '已执行',
  '已搜索',
  '已记住',
  '找到',
  // 通用查询工具（顺序在「已查看」之后，避免「已查」截胡「已查看」）
  '已获取',
  '已翻译',
  '已生成',
  '已调研',
  '已查',
]

/** 中文界面：按前缀拆「动作 + 目标（尾部）」，保持原有展示口径 */
function splitZh(label: string): ToolLabelParts {
  const s = label || ''
  for (const p of ACT_PREFIXES) {
    if (!s.startsWith(p)) continue
    let rest = s.slice(p.length).trim()
    let tail = ''
    const m = /^(.*?)（(.+)）$/.exec(rest)
    if (m) {
      rest = (m[1] || '').trim()
      tail = m[2] || ''
    } else {
      // 「已编辑 a.ts，但有语法错误」「已编辑 a.ts，但文件已被外部改动」：把「，但…」拆到尾部说明，
      // 否则整句会被当成文件名显示（Edited 文件已被外部改动）
      const b = /^(.*?)，但(.+)$/.exec(rest)
      if (b) {
        rest = (b[1] || '').trim()
        tail = b[2] || ''
      }
    }
    return { verb: p, target: rest, tail }
  }
  return { verb: '', target: s, tail: '' }
}

/** 后端固定目标词（工作区根目录等）跟随界面语言；路径 / 文件名原样保留 */
const FIXED_TARGET: Record<string, string> = {
  '工作区根目录': 'workspace root',
  '工具': 'tools',
}

function enTarget(s: string): string {
  return FIXED_TARGET[s] ?? s
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function items(n: number): string {
  return plural(n, 'item', 'items')
}

function matches(n: number): string {
  return plural(n, 'match', 'matches')
}

function files(n: number): string {
  return plural(n, 'file', 'files')
}

function tools(n: number): string {
  return plural(n, 'tool', 'tools')
}

/** 短标签（失败原因 / 状态短语）精确映射。未列出的回退原样（模型数据或专名）。 */
const SHORT_EN: Record<string, string> = {
  '路径无效': 'Invalid path',
  '写入失败': 'Write failed',
  '没有工作区': 'No workspace',
  '禁止递归': 'Recursion not allowed',
  '缺少编排调用': 'Missing batch calls',
  '目录不存在': 'Directory not found',
  '读取失败': 'Read failed',
  '文件不存在': 'File not found',
  '参数不全': 'Missing parameters',
  '编辑未生效': 'Edit not applied',
  '缺少通配符': 'Missing glob pattern',
  '缺少搜索词': 'Missing query',
  '搜索词无效': 'Invalid query',
  '正则无效': 'Invalid regex',
  '搜索词过长': 'Query too long',
  '文件太大': 'File too large',
  '缺少命令': 'Missing command',
  '命令已拦截': 'Command blocked',
  '沙箱已拦截': 'Sandbox blocked',
  '启动失败': 'Failed to start',
  '会话不存在': 'Session not found',
  '缺少输入': 'Missing input',
  '任务不存在': 'Task not found',
  '缺少地址': 'Missing URL',
  '不支持 file://': 'file:// not supported',
  '没绑工作区': 'No workspace bound',
  'Git branches 失败': 'Git branches failed',
  '缺少分支名': 'Missing branch name',
  '切换分支失败': 'Branch switch failed',
  '缺少提交说明': 'Missing commit message',
  '不是 git 仓库': 'Not a git repository',
  'git status 失败': 'git status failed',
  '没有可提交的改动': 'Nothing to commit',
  'git add 失败': 'git add failed',
  'git commit 失败': 'git commit failed',
  '缺少关键词': 'Missing query',
  '没有命中': 'No matches',
  '没有符号': 'No symbols',
  '没有匹配的工具': 'No matching tools',
  '没有用量记录': 'No usage records',
  '读取用量失败': 'Failed to read usage',
  '缺少会话': 'Missing conversation',
  '没有压缩存档': 'No archived history',
  '超出存档范围': 'Archive range exceeded',
  '缺少目标': 'Missing goal',
  '目标已设定': 'Goal set',
  '目标已取消': 'Goal cancelled',
  '目标已暂停': 'Goal paused',
  '目标已继续': 'Goal resumed',
  '没有目标': 'No goal',
  '缺少文件': 'Missing file',
  '路径越界': 'Path out of bounds',
  '语义跳转不可用': 'Semantic navigation unavailable',
  '语义引用不可用': 'Semantic references unavailable',
  '诊断不可用': 'Diagnostics unavailable',
  '诊断通过': 'Diagnostics passed',
  '缺少 build_dir': 'Missing build_dir',
  '缺少工具名': 'Missing tool names',
  '缺少 pattern': 'Missing pattern',
  '不是有效笔记本': 'Invalid notebook',
  '单元格越界': 'Cell out of range',
  '不是支持的图片': 'Unsupported image',
  '文件过大': 'File too large',
  '图片数据无效': 'Invalid image data',
  '搜索失败': 'Search failed',
  '缺少链接': 'Missing URL',
  '没提取到正文': 'No content extracted',
  '网页读取失败': 'Page read failed',
  '缺少内容': 'Missing content',
  '保存失败': 'Save failed',
  '没有内容': 'No content',
  '内容被拦截': 'Content blocked',
  '计划为空': 'Empty plan',
  '生成失败': 'Generation failed',
  '监控不存在': 'Monitor not found',
  '路径错误': 'Invalid path',
  '未知操作': 'Unknown action',
  '缺任务内容': 'Missing task prompt',
  '缺时间': 'Missing time',
  '时间格式错': 'Invalid time format',
  '缺少任务': 'Missing task',
  '缺少任务列表': 'Missing task list',
  '没有有效任务': 'No valid tasks',
  '成员不存在': 'Member not found',
  '参数不对': 'Invalid parameters',
  '任务清单为空': 'Empty todo list',
  '缺少技能名': 'Missing skill name',
  '技能不存在': 'Skill not found',
  '工具未实现': 'Tool not implemented',
  '选项不足': 'Not enough options',
  '用户未选择': 'User made no choice',
  '已停止': 'Stopped',
  '已终止任务': 'Task terminated',
  '已写入输入': 'Input sent',
  '任务还在运行': 'Task still running',
  '已回复': 'Replied',
  '审阅完成': 'Review complete',
  '任务已删除': 'Task deleted',
  '通知已发': 'Notification sent',
  '远程任务已建': 'Remote task created',
  '分叉已准备': 'Fork ready',
  'artifact 已生成': 'Artifact generated',
  '计划模式已拦截写操作': 'Plan mode blocked the write',
  '当前模型不支持看图': 'Current model does not support images',
  'MCP 服务器不存在': 'MCP server not found',
  'MCP 调用失败': 'MCP call failed',
  '用户没要图，卡片已拦截': 'Card blocked (no visual requested)',
  '未知动作': 'Unknown action',
  '预览面板无响应': 'Preview panel not responding',
  '用户未批准写入': 'Write not approved',
  '用户未批准桌面操作': 'Desktop action not approved',
  '用户未批准执行': 'Execution not approved',
  '后台任务列表': 'Background tasks',
  '工具检索': 'Tool search',
  '用量统计': 'Usage stats',
  '历史取回': 'Archive recall',
  '定时任务': 'Scheduled tasks',
  '工作树': 'Worktree',
  '联网检索': 'Web search',
  '网页读取': 'Page read',
  '资料库检索': 'Knowledge search',
  '任务已过期': 'Task expired',
  '资料库检索：没给关键词': 'Knowledge search: no query given',
  '项目记忆需要工作区': 'Project memory requires a workspace',
  '浏览器走对话通道': 'Browser actions go through the chat channel',
  '缺少画面描述': 'Missing image description',
  '生图失败（可改用代码生成）': 'Image generation failed (code fallback available)',
  '没找到该任务': 'Task not found',
  '已生成图片': 'Image generated',
  '参数错误': 'Invalid parameters',
  '已完成': 'Done',
}

type Rule = (s: string) => ToolLabelParts | null

function p(verb: string, target: string, tail = ''): ToolLabelParts {
  return { verb, target, tail }
}

const RULES: Rule[] = [
  // ---- 整段固定句式（先匹配，避免被「已读取」等前缀截胡） ----
  (s) => {
    const m = /^只读批量编排：(\d+)\s*项（(\d+)ms）$/.exec(s)
    return m ? p('Read-only batch', `${m[1]} calls`, `${m[2]}ms`) : null
  },
  (s) => {
    const m = /^已列出\s+(.+?)（(\d+)\s*项）$/.exec(s)
    return m ? p('Listed', enTarget(m[1] || ''), items(Number(m[2]))) : null
  },
  (s) => {
    const m = /^已按十六进制查看\s+(.+?)（(.+?)，(\d+)\s*字节）$/.exec(s)
    return m ? p('Viewed hex', m[1] || '', `${m[2]}, ${m[3]} bytes`) : null
  },
  (s) => {
    const m = /^(.+?)\s+是二进制文件（(.+?)，(\d+)\s*字节）$/.exec(s)
    return m ? p('Skipped binary', m[1] || '', `${m[2]}, ${m[3]} bytes`) : null
  },
  (s) => {
    const m = /^重复读取已跳过（同参数第\s*(\d+)\s*次）$/.exec(s)
    return m ? p('Duplicate read skipped', '', `same args #${m[1]}`) : null
  },
  (s) => {
    const m = /^已读取\s+(.+?)（第\s*(\d+)\s*-\s*(\d+)\s*行[，,]\s*共\s*(\d+)\s*行）$/.exec(s)
    return m ? p('Read', m[1] || '', `lines ${m[2]}-${m[3]} of ${m[4]}`) : null
  },
  (s) => {
    const m = /^已读取图片\s+(.+?)（(.+?)）$/.exec(s)
    return m ? p('Read image', m[1] || '', m[2] || '') : null
  },
  (s) => {
    const m = /^已读取网页（(\d+)\s*字）$/.exec(s)
    return m ? p('Read page', '', `${m[1]} chars`) : null
  },
  (s) => (s === '已读取网页' ? p('Read page', '') : null),
  (s) => {
    const m = /^已列出\s+([^（]+)$/.exec(s)
    return m ? p('Listed', enTarget(m[1] || '')) : null
  },
  (s) => {
    const m = /^已搜索\s+([^（]+)$/.exec(s)
    return m ? p('Searched', m[1] || '') : null
  },
  (s) => (s === '任务清单已更新' ? p('Todo list updated', '') : null),
  (s) => {
    const m = /^已创建提醒\s+(.+)$/.exec(s)
    return m ? p('Reminder created', m[1] || '') : null
  },
  (s) => {
    const m = /^已记住\s+(.+)$/.exec(s)
    return m ? p('Remembered', m[1] || '') : null
  },
  (s) => {
    const m = /^已搜索\s+(.+?)（(\d+)\s*处(，已截断)?）$/.exec(s)
    return m ? p('Searched', m[1] || '', `${matches(Number(m[2]))}${m[3] ? ', truncated' : ''}`) : null
  },
  (s) => {
    const m = /^已搜索「(.+?)」，(\d+)\s*条结果$/.exec(s)
    return m ? p('Searched', `"${m[1]}"`, `${m[2]} results`) : null
  },
  (s) => {
    const m = /^「(.+?)」没有搜到资料$/.exec(s)
    return m ? p('No results for', `"${m[1]}"`) : null
  },
  (s) => {
    const m = /^资料库没有「(.+?)」$/.exec(s)
    return m ? p('Not in knowledge base', `"${m[1]}"`) : null
  },
  (s) => {
    const m = /^找到\s+(\d+)\s+条相关资料$/.exec(s)
    return m ? p('Found', plural(Number(m[1]), 'related entry', 'related entries')) : null
  },
  (s) => {
    const m = /^找到\s+(\d+)\s+个(文件|工具)$/.exec(s)
    return m ? p('Found', m[2] === '文件' ? files(Number(m[1])) : tools(Number(m[1]))) : null
  },
  (s) => {
    const m = /^找到\s+(\d+)\/(\d+)\s+个工具$/.exec(s)
    return m ? p('Found tools', `${m[1]}/${m[2]}`) : null
  },
  (s) => {
    const m = /^找到\s+(\d+)\s+个文件$/.exec(s)
    return m ? p('Found', files(Number(m[1]))) : null
  },
  (s) => {
    const m = /^文件太大（([\d.]+)\s*MB）$/.exec(s)
    return m ? p('File too large', '', `${m[1]} MB`) : null
  },
  (s) => {
    const m = /^(.+?)\s+是二进制文件$/.exec(s)
    return m ? p('Skipped binary', m[1] || '') : null
  },
  (s) => {
    const m = /^已写入\s+(.+?)，但文件已被外部改动$/.exec(s)
    return m ? p('Wrote', m[1] || '', 'file changed externally') : null
  },
  (s) => {
    const m = /^已编辑\s+(.+?)，但文件已被外部改动$/.exec(s)
    return m ? p('Edited', m[1] || '', 'file changed externally') : null
  },
  (s) => {
    const m = /^已写入\s+(.+?)，但有语法错误$/.exec(s)
    return m ? p('Wrote', m[1] || '', 'syntax errors') : null
  },
  (s) => {
    const m = /^已编辑\s+(.+?)，但有语法错误$/.exec(s)
    return m ? p('Edited', m[1] || '', 'syntax errors') : null
  },
  (s) => {
    const m = /^已写入\s+(.+)$/.exec(s)
    return m ? p('Wrote', m[1] || '') : null
  },
  (s) => {
    const m = /^已编辑\s+(.+)$/.exec(s)
    return m ? p('Edited', m[1] || '') : null
  },
  (s) => {
    const m = /^已读取\s+(.+)$/.exec(s)
    return m ? p('Read', m[1] || '') : null
  },
  (s) => {
    const m = /^已查看\s+(.+)$/.exec(s)
    return m ? p('Viewed', m[1] || '') : null
  },
  (s) => {
    const m = /^已记住：(.+)$/.exec(s)
    return m ? p('Remembered', m[1] || '') : null
  },
  (s) => {
    const m = /^已创建提醒：(.+)$/.exec(s)
    return m ? p('Reminder created', m[1] || '') : null
  },
  (s) => {
    const m = /^已生成可视化：(.+)$/.exec(s)
    return m ? p('Generated visualization', m[1] || '') : null
  },
  (s) => {
    const m = /^已生成\s+(\d+)\s+张图片（(.+)）$/.exec(s)
    return m ? p('Generated', plural(Number(m[1]), 'image', 'images'), m[2] || '') : null
  },
  (s) => {
    const m = /^已加载技能「(.+?)」$/.exec(s)
    return m ? p('Loaded skill', m[1] || '') : null
  },
  (s) => {
    const m = /^已切换到分支\s+(.+)$/.exec(s)
    return m ? p('Switched to branch', m[1] || '') : null
  },
  (s) => {
    const m = /^分支列表（(\d+)\s*个）$/.exec(s)
    return m ? p('Branches', plural(Number(m[1]), 'branch', 'branches')) : null
  },
  (s) => {
    const m = /^Git 快照已提交：(.+)$/.exec(s)
    return m ? p('Git snapshot committed', m[1] || '') : null
  },
  (s) => {
    if (s === '未提交改动统计（无改动）') return p('Uncommitted changes', '', 'none')
    if (s === '未提交改动统计') return p('Uncommitted change stats', '')
    return null
  },
  (s) => {
    const m = /^Git (.+?)（干净）$/.exec(s)
    return m ? p(`Git ${m[1]}`, '', 'clean') : null
  },
  (s) => {
    const m = /^Git (.+?)\s*失败$/.exec(s)
    return m ? p(`Git ${m[1]} failed`, '') : null
  },
  (s) => {
    const m = /^按需查找\s*·\s*(\d+)\s*个文件$/.exec(s)
    return m ? p('Search', files(Number(m[1]))) : null
  },
  (s) => {
    const m = /^符号列表（(\d+)）$/.exec(s)
    return m ? p('Symbols', String(m[1])) : null
  },
  (s) => {
    const m = /^用量统计（近\s*(\d+)\s*条）$/.exec(s)
    return m ? p('Usage stats', `last ${m[1]} entries`) : null
  },
  (s) => {
    const m = /^取回存档\s+(\d+)-(\d+)\/(\d+)$/.exec(s)
    return m ? p('Restored archive', `${m[1]}-${m[2]}/${m[3]}`) : null
  },
  (s) => {
    const m = /^目标：(.+)$/.exec(s)
    return m ? p('Goal', m[1] || '') : null
  },
  (s) => {
    const m = /^跳到定义（(\d+)\s*处）$/.exec(s)
    return m ? p('Went to definition', '', plural(Number(m[1]), 'location', 'locations')) : null
  },
  (s) => {
    const m = /^找到引用（(\d+)\s*处）$/.exec(s)
    return m ? p('Found references', '', plural(Number(m[1]), 'location', 'locations')) : null
  },
  (s) => {
    const m = /^诊断发现\s*(\d+)\s*项$/.exec(s)
    return m ? p('Diagnostics', plural(Number(m[1]), 'issue', 'issues')) : null
  },
  (s) => {
    const m = /^已挂载\s*(\d+)\s*个工具目录$/.exec(s)
    return m ? p('Mounted', plural(Number(m[1]), 'tool dir', 'tool dirs')) : null
  },
  (s) => {
    const m = /^工具链探测：(\d+)\s*就绪\s*\/\s*(\d+)\s*缺失$/.exec(s)
    return m ? p('Toolchain', `${m[1]} ready / ${m[2]} missing`) : null
  },
  (s) => {
    const m = /^批量替换：(\d+)\s*个文件\s*(\d+)\s*处$/.exec(s)
    return m ? p('Replaced', `${matches(Number(m[2]))} in ${files(Number(m[1]))}`) : null
  },
  (s) => {
    const m = /^已更新单元格\s+(\d+)$/.exec(s)
    return m ? p('Updated cell', String(m[1])) : null
  },
  (s) => {
    const m = /^网页返回\s+(\d+)$/.exec(s)
    return m ? p('Page returned', String(m[1])) : null
  },
  (s) => {
    const m = /^计划已提交\s*·\s*(\d+)\s*步（待批准）$/.exec(s)
    return m ? p('Plan submitted', plural(Number(m[1]), 'step', 'steps'), 'pending approval') : null
  },
  (s) => {
    const m = /^已压缩\s*(\d+)\s*条历史$/.exec(s)
    return m ? p('Compacted', plural(Number(m[1]), 'message', 'messages')) : null
  },
  (s) => {
    const m = /^(\d+)\s*个后台任务$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'background task', 'background tasks')) : null
  },
  (s) => {
    const m = /^(\d+)\s*个监控$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'monitor', 'monitors')) : null
  },
  (s) => {
    const m = /^(\d+)\s*个定时任务$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'scheduled task', 'scheduled tasks')) : null
  },
  (s) => {
    const m = /^共\s*(\d+)\s*个任务$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'task', 'tasks')) : null
  },
  (s) => {
    const m = /^(\d+)\s*路子代理完成$/.exec(s)
    return m ? p('', `${m[1]} subagents completed`) : null
  },
  (s) => {
    const m = /^(\d+)\s*路工作流完成$/.exec(s)
    return m ? p('', `${m[1]} workflow lanes completed`) : null
  },
  (s) => {
    const m = /^(\d+)\s*个成员$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'member', 'members')) : null
  },
  (s) => {
    const m = /^(\d+)\s*个工作树$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'worktree', 'worktrees')) : null
  },
  (s) => {
    const m = /^(\d+)\s*个文件已修改$/.exec(s)
    return m ? p('', `${m[1]} files changed`) : null
  },
  (s) => {
    const m = /^子代理失败：(.+)$/.exec(s)
    return m ? p('Subagent failed', m[1] || '') : null
  },
  (s) => {
    const m = /^子代理完成（(.+)）$/.exec(s)
    return m ? p('Subagent done', m[1] || '') : null
  },
  (s) => {
    const m = /^派活失败：(.+)$/.exec(s)
    return m ? p('Assignment failed', m[1] || '') : null
  },
  (s) => {
    const m = /^成员完成（(.+)）$/.exec(s)
    return m ? p('Member done', m[1] || '') : null
  },
  (s) => {
    const m = /^追问失败：(.+)$/.exec(s)
    return m ? p('Follow-up failed', m[1] || '') : null
  },
  (s) => {
    const m = /^审阅失败：(.+)$/.exec(s)
    return m ? p('Review failed', m[1] || '') : null
  },
  (s) => {
    const m = /^完成判定：(.+)$/.exec(s)
    return m ? p('Completion verdict', m[1] || '') : null
  },
  (s) => {
    const m = /^通道\s+(.+)$/.exec(s)
    return m ? p('Channel', m[1] || '') : null
  },
  (s) => {
    const m = /^已设置\s*(\d+)s\s*后唤醒$/.exec(s)
    return m ? p('Wake-up scheduled', `${m[1]}s`) : null
  },
  (s) => {
    const m = /^开始监控\s+(.+)$/.exec(s)
    return m ? p('Monitoring', m[1] || '') : null
  },
  (s) => {
    const m = /^浏览器\s+(.+?)(?:\s*·\s*分数\s+(.+))?$/.exec(s)
    if (!m || !/^(click|eval|play|stop|status|screenshot|view|key|open|scroll|type|wait|hover|select)$/i.test(m[1] || '')) return null
    return p('Browser', m[1] || '', m[2] ? `score ${m[2]}` : '')
  },

  // ---- 退出码 / 会话 / 后台任务类 ----
  (s) => {
    const m = /^桌面 › (.+)$/.exec(s)
    if (!m) return null
    const map: Record<string, string> = {
      截图: 'Screenshot', 截图看屏: 'Screenshot', 鼠标点击: 'Click', 移动鼠标: 'Move cursor',
      输入文字: 'Type text', 按键: 'Key press', 剪贴板: 'Clipboard', 列窗口: 'List windows',
      激活窗口: 'Activate window', 控件树: 'UI tree', 探测: 'Ping', 滚动: 'Scroll',
      拖拽: 'Drag', 窗口管理: 'Window', 启动应用: 'Launch app', 控件操作: 'UIA action',
      批量操作: 'Batch actions', 显示器: 'Displays', 文字识别: 'OCR',
      图像匹配: 'Image match', 读取内容: 'Read text', 等待变化: 'Wait change',
      窗口贴边: 'Snap window', 左右分屏: 'Tile windows', 操作宏: 'Macros',
      保存宏: 'Save macro', 删除宏: 'Delete macro', 开始录制: 'Record macro', 结束录制: 'Stop recording',
      按键长按: 'Hold key', 拟人轨迹移动: 'Glide cursor', 逐字键盘输入: 'Human typing',
      剪贴板图片: 'Clipboard image', 屏幕取色: 'Pick color', 应用卡死检测: 'App health',
    }
    const v = map[m[1] || '']
    return v ? p(v, '') : null
  },
  (s) => {
    const m = /^命令失败：(.+)（退出码\s*(-?\d+)）$/.exec(s)
    return m ? p('Failed', m[1] || '', `exit ${m[2]}`) : null
  },
  (s) => {
    const m = /^已执行\s*(.*?)（退出码\s*(-?\d+)）$/.exec(s)
    return m ? p('Ran', (m[1] || '').replace('：', ': '), `exit ${m[2]}`) : null
  },
  (s) => {
    const m = /^会话已结束（退出码\s*(-?\d+)）$/.exec(s)
    return m ? p('Session ended', '', `exit ${m[1]}`) : null
  },
  (s) => {
    const m = /^交互式会话运行中（(.+)）$/.exec(s)
    return m ? p('Interactive session running', m[1] || '') : null
  },
  (s) => {
    const m = /^后台任务已启动（(.+)）$/.exec(s)
    return m ? p('Background task started', m[1] || '') : null
  },
  (s) => {
    const m = /^命令超过\s*(\d+)\s*秒，已转后台继续（(.+)）$/.exec(s)
    return m ? p('Command exceeded limit — moved to background', m[2] || '', `${m[1]}s`) : null
  },
  (s) => {
    const m = /^任务已结束（退出码\s*(-?\d+)）$/.exec(s)
    return m ? p('Task ended', '', `exit ${m[1]}`) : null
  },
  (s) => {
    const m = /^任务清单已更新（(\d+)\/(\d+)\s*完成）$/.exec(s)
    return m ? p('Todo list updated', `${m[1]}/${m[2]} done`) : null
  },
  (s) => {
    const m = /^已在右侧预览打开：(.+)$/.exec(s)
    return m ? p('Opened in right preview', m[1] || '') : null
  },
  (s) => {
    const m = /^(\d+)\s*处改动$/.exec(s)
    return m ? p('', plural(Number(m[1]), 'change', 'changes')) : null
  },
  // ---- 通用查询工具（时间/天气/翻译/IP/Whois/行情/调研/二维码）：英文界面别露中文 ----
  (s) => (s === '已获取当前时间' ? p('Got time', '') : null),
  (s) => {
    const m = /^已查\s+(.+?)\s*天气$/.exec(s)
    return m ? p('Checked weather', m[1] || '') : null
  },
  (s) => {
    const m = /^已翻译（(.+?)）$/.exec(s)
    return m ? p('Translated', '', m[1] || '') : null
  },
  (s) => {
    const m = /^已查\s+IP\s+(.+)$/.exec(s)
    return m ? p('Looked up IP', m[1] || '') : null
  },
  (s) => {
    const m = /^已查域名\s+(.+)$/.exec(s)
    return m ? p('Looked up domain', m[1] || '') : null
  },
  (s) => (s === '已生成二维码' ? p('Generated QR code', '') : null),
  (s) => (s === '已查行情' ? p('Checked market', '') : null),
  (s) => {
    const m = /^已调研「(.+?)」$/.exec(s)
    return m ? p('Researched', `"${m[1]}"`) : null
  },
]

function splitEn(label: string): ToolLabelParts {
  const s = label || ''
  for (const rule of RULES) {
    const r = rule(s)
    if (r) return r
  }
  if (SHORT_EN[s]) return { verb: '', target: SHORT_EN[s], tail: '' }
  return { verb: '', target: s, tail: '' }
}

/** 解析工具活动标签：中文返回原始拆句（动作 + 目标 + 尾部），英文返回翻译后的拆句 */
export function parseToolLabel(label: string): ToolLabelParts {
  const s = label || ''
  if (lang.value !== 'en') return splitZh(s)
  return splitEn(s)
}

/** 英文界面下对整段 label 的兜底翻译（供 od-cap 等直接显示整段的地方用） */
export function localizeToolLabel(label: string): string {
  if (!label || lang.value !== 'en') return label
  const parts = parseToolLabel(label)
  const head = [parts.verb, parts.target].filter(Boolean).join(' ')
  return parts.tail ? `${head} (${parts.tail})` : head || label
}
