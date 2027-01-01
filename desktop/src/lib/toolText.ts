/** 对外展示时把英文工具名换成动作词：模型正文/思考里常写「我用 ws_read_file 读一下」，
 *  这类内部实现细节不该给用户看。动作词走 i18n，跟随界面语言（zh/en）；
 *  正文与思考的实际内容由模型按提问语言生成，不在这里翻译。 */
import { t } from './i18n'

const NAMES: Record<string, string> = {
  ws_read_file: '读取文件',
  ws_write_file: '写入文件',
  ws_edit_file: '修改文件',
  apply_patch: '应用补丁',
  ws_replace_in_files: '批量替换',
  ws_list_dir: '查看目录',
  ws_run_command: '执行命令',
  ws_task_output: '查看后台任务',
  ws_grep: '搜索内容',
  ws_glob: '查找文件',
  ws_symbols: '查找符号',
  ws_definition: '跳转定义',
  ws_references: '查找引用',
  ws_diagnostics: '检查诊断',
  ws_git: '查看版本',
  ws_review: '审阅改动',
  ws_verify: '验证结果',
  ws_agent: '派子任务',
  ws_agents: '并行子任务',
  ws_team: '组建团队',
  ws_send: '发送消息',
  ws_workflow: '编排任务',
  ws_plan: '制定计划',
  ws_preview: '打开预览',
  ws_browser: '操作预览',
  cu_desktop: '操控电脑',
  ws_goal: '设定目标',
  ws_fork: '分叉会话',
  ws_compact: '压缩上下文',
  ws_tool_search: '查找工具',
  ws_toolchain: '检查工具链',
  ws_notebook_edit: '编辑笔记',
  ws_read_media: '查看媒体',
  ws_usage: '查看用量',
  ws_artifact: '生成文件',
  ws_notify: '发送通知',
  ws_remote: '远程任务',
  ws_wakeup: '定时唤醒',
  ws_monitor: '后台监控',
  ws_cron: '定时任务',
  ws_channel: '发送消息',
  web_search: '联网搜索',
  read_url: '读取网页',
  search_knowledge: '搜索资料',
  generate_image: '生成图片',
  manage_reminders: '设置提醒',
  save_memory: '保存记忆',
  show_widget: '生成图表',
  todo_write: '更新清单',
  ask_choice: '征询选择',
  use_skill: '加载技能',
  mcp_call: '调用工具',
}

/** 名字后跟括号/尖括号/参数时，动词化：「ws_read_file(...)」→「读取文件」。
 *  文案取 i18n 的 tool.* 键（跟随界面语言），缺键时回退内置中文表。 */
export function humanizeToolNames(s: string): string {
  if (!s) return ''
  return s.replace(/\b([A-Za-z_][\w]*)\b/g, (m) => {
    if (!(m in NAMES)) return m
    const key = `tool.${m}`
    const localized = t(key)
    return localized === key ? NAMES[m] : localized
  })
}

/** 过滤模型写进正文的「边做边说」过程旁白（对齐 Kimi：工具过程折叠，正文只给结论）。
 *  只丢明显的独白句，且整段都为旁白时才丢该段；含真实结论（验证结果/改动清单）的段落保留。
 *  命中模式都带「我正在做 / 让我去看 / 报错说明 / 问题可能是」这类进行时态，不会误伤结论句。 */
const NARRATION = [
  /^(正在|现在|接着|然后|先|再|同时)(编辑|写入|修改|插入|确认|检查|查看|读取|重跑|重新执行|编译|构建|定位|搜索|尝试)/,
  /^已(插入|写入|修改|改好|读取|确认)[^。！\n]{0,40}(现在|接下来|开始|准备)(确认|检查|查看|编译|重跑|执行|搜索|读取|尝试)/,
  /^让我(看看|看一下|检查|确认|直接|先|再|试试|读)/,
  /^(这说明|说明这个|这意味着|看来|问题可能是|原因可能是|可能是因为)/,
  /^(需要先|需要查看|需要确认|得先|得看一下)/,
  /^(make|编译|构建)\s*(命令)?\s*报错说明/,
  /^(构建|编译)(目录|工具链)(默认)?(存在|未就绪|已挂载|已就绪)/,
  // 自我宣言式开场白（「我来帮你搜一下…」「我先去查查…」）——结论不这样开头
  /^(我来|我帮你|我先|我去|我接着)(帮你)?(搜|查|找|看|读|试|确认|检查|整理|翻)/,
  // 检索反思 + 换路：搜完自评「结果不理想/偏泛」再说「换个关键词/方式」，
  // 是典型的过程旁白，正文只留最终结论。同一段话已被后端归档到时间线「过程说明」，正文再留一份就会重复。
  /^(搜索|检索|查询)(结果)?[^。！\n]{0,20}(不理想|偏泛|不够|太少|不准|不理想)[^。！\n]{0,60}(换|再试|精确|调整|换个)/,
  /^(结果|搜到)[^。！\n]{0,20}(不理想|偏泛|不够|太少|不准)[^。！\n]{0,60}(换|再试|精确|调整|换个)/,
  /^(我)?(换个|换一个|换种|换几种)(方式|思路|关键词|角度|方向|方法)/,
  /^我再(换|试|搜|找|用)[^。！\n]{0,30}(关键词|方式|思路|方向|试试|搜索)/,
]
function isNarration(line: string): boolean {
  const t = line.trim()
  if (!t) return false
  // 段末带结论信号的句子不丢（「…编译通过」「…退出码 0」「已生成 xxx.elf」）
  if (/编译通过|退出码\s*0|构建成功|已生成\s*[\w./-]+\.(elf|bin|hex|exe)|验证通过|全部(完成|通过)/.test(t)) return false
  return NARRATION.some((r) => r.test(t))
}

export function stripNarration(s: string): string {
  if (!s) return ''
  // 按空行分段：只丢「整段都是旁白」的段；混合段只过滤旁白行
  return s
    .split(/\n{2,}/)
    .map((para) => {
      const lines = para.split('\n')
      const kept = lines.filter((l) => !isNarration(l))
      // 整段都被判为旁白 → 丢掉；否则保留未命中行（去掉旁白留下的空行）
      return kept.length ? kept.join('\n').trim() : ''
    })
    .filter(Boolean)
    .join('\n\n')
}


export function retractTrailingCommentary(source: string, commentary: string): { text: string; removed: boolean } {
  const raw = String(commentary || '')
  const target = raw.trim()
  if (!target) return { text: source, removed: false }
  if (source.endsWith(raw)) return { text: source.slice(0, source.length - raw.length).trimEnd(), removed: true }
  const endTrim = source.trimEnd()
  if (endTrim.endsWith(target)) return { text: endTrim.slice(0, endTrim.length - target.length).trimEnd(), removed: true }
  return { text: source, removed: false }
}
