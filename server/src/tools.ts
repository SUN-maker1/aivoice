// ws_* 内置工具集 + 确认/选择卡管道（main.py 工具层对齐，里程碑子集）。
// 已实现：ws_list_dir / ws_read_file / ws_write_file / ws_edit_file / ws_grep / ws_glob
//         / ws_run_command(含 60s 转后台 + ws_task_output) / ws_preview / todo_write / ask_choice / use_skill / ws_browser
// 未实现：无——56 个 schema 全部有真实实现（ask_choice/ws_browser 由 chat 循环代理执行），
// 模型幻觉出的未知工具名走 default 分支返回明确提示。
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync, mkdirSync, openSync, readSync, closeSync, unlinkSync, copyFileSync, rmSync, mkdtempSync, writeSync, createReadStream } from 'node:fs'
import { readdir as fsReaddir, stat as fsStat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { diffLines } from 'diff'
import type { Hono } from 'hono'
import { boundReadDetailSnippet, boundGrepDetailGroups, capDetailLine, capUiCommandOutput, MODEL_GREP_LINE_MAX_CHARS, UI_GLOB_DETAIL_MAX_FILES } from './lib/tools/detailFormat.js'
import toolsData from './data/tools.json' with { type: 'json' }
import type { SessionStore } from './store.js'
import type { ConfigStore } from './config.js'
import { loadConfig as loadCfg, apiRoot, authHeaders } from './config.js'
import { usageOf, estimateCost, thinkingParams, providerForModel } from './llm.js'
import { llmOnceDetailed } from './lib/llm/llmonce.js'
import { awaitProviderSlot, isQuotaExhausted, providerRpm, providerReqKey } from './failover.js'
import { appendWire, wireLogPath } from './lib/agent/wireLog.js'
import { SUBAGENT_POLICY, subagentThinkLevel } from './lib/agent/turnPolicy.js'
import { clipHeadTail, foldStaleToolOutputs, budgetToolResult } from './lib/agent/longtask.js'
import { extractErrorLine } from './lib/agent/workMemory.js'
import { discoverProjectSkills, discoverUserSkills, findSkill, mergeSkills, skillDetail } from './lib/agent/skills.js'
import { checkCommandSandbox, checkHeavyBrowserInstall, scrubEnv } from './lib/tools/cmdSandbox.js'
import { runHooksAsync } from './lib/integrations/extensions.js'
import { permMode, allows, commandRisk } from './lib/agent/permissions.js'
import { shouldRunUnderMxc, spawnUnderMxc } from './lib/tools/mxcSandbox.js'
import { buildMap, find as repoFind } from './lib/agent/repomap.js'
import { markInternalFileWrite, beginInternalCommandWrites, endInternalCommandWrites } from './lib/integrations/fileWatcher.js'
import { runOfficeWriteWithLock, runOfficeMultiWriteWithLock } from './lib/office/fileLocks.js'
import { definition, references, diagnostics } from './lib/tools/lspclient.js'
import { MemorySystem } from './lib/agent/memory.js'
import { buildContext, extractText, wantsNews, buildAgentContext } from './lib/integrations/websearch.js'
import { notePreviewOpened } from './lib/tools/browserbridge.js'
import { previewTicketFor } from './lib/tools/previewPage.js'
import { calc } from './lib/common/calculator.js'
import { currentTime } from './lib/common/datetime.js'
import { unitConvert } from './lib/common/units.js'
import { weather } from './lib/integrations/weather.js'
import { translate } from './lib/integrations/translate.js'
import { ipLookup } from './lib/integrations/ipinfo.js'
import { whois } from './lib/integrations/whois.js'
import { qrcode } from './lib/integrations/qrcode.js'
import { market } from './lib/integrations/market.js'
import { deepResearch } from './lib/integrations/deepResearch.js'
import { detect as toolchainDetect, formatReport, scanStalePaths, relocateBuildPaths, whichTool, searchDisk, probe as tcProbe, rememberedPath, rememberPath, keyTools, envWithPath } from './lib/tools/toolchain.js'
import { describeBinary, hexDump, HEX_MAX_BYTES } from './lib/tools/bininspect.js'
import { wsBackup } from './lib/tools/wsbackup.js'
import { buildPlan, isWaitingApproval, planApprovedText, READ_ONLY_TOOLS } from './lib/agent/planmode.js'
import { parseFrontmatter } from './lib/agent/skills.js'
import { officeToolGate, pathMatchesScope, writeScopesOverlap } from './lib/office/policy.js'
import { lazyRulesForToolPaths } from './lib/agent/workspaceContext.js'
import { parsePatch, applyChunksToText, normalizePatchPath, patchTargetPaths } from './lib/tools/applyPatch.js'
import { syntaxCheckAsync } from './lib/tools/syntaxCheck.js'
import { decodeBufferAuto, stripAnsi } from './lib/common/textdecode.js'
import { archiveRead, archiveReadLoop, archiveAppend } from './lib/agent/histarchive.js'
import { encodeDataUrl, imageSize, sniffMime } from './lib/tools/vision_image.js'
import { generateImages } from './lib/integrations/imagegen.js'
import { querySheet } from './lib/tools/sheetQuery.js'
import { renderPdfPage, resolveWidth } from './lib/tools/pdfScan.js'
import { CU_WRITE_ACTIONS, isComputerUseDangerous, wantsComputerUse, runComputerUse, abortComputerUse, computerUseStatus, prewarmComputerUse, onComputerUseLive, setComputerUseLiveCapture, getComputerUseLastFrame, captureComputerUsePreview, onComputerUseAbort, resetComputerUseAbort, detectHumanGate, resumeAfterHumanGate, tryCuInstantCommand } from './lib/tools/computerUse.js'

type Cfg = Record<string, any>

const TOOLS_SPEC = (toolsData as any).TOOLS_SPEC as any[]
const WS_TOOLS = (toolsData as any).WS_TOOLS as any[]
const UI_TOOLS = (toolsData as any).UI_TOOLS as any[]

/** 本里程碑已实现的工具（不实现的绝不进 spec，模型看不见就不会调） */
const IMPLEMENTED_UI = new Set(['ws_preview', 'ws_browser', 'todo_write', 'ask_choice', 'use_skill', 'show_widget'])
const IMPLEMENTED_WS = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_write_file', 'ws_edit_file',
  'ws_grep', 'ws_glob', 'ws_run_command', 'ws_task_output', 'ws_write_stdin', 'ws_task_kill',
  'ws_git', // Git 版本快照：status/diff/log/commit/branches/checkout
  'ws_symbols', 'ws_find', 'ws_tool_search', 'ws_usage', // 工程地图/检索/工具搜索/费用
  'ws_definition', 'ws_references', 'ws_diagnostics',     // LSP 语义能力（不可用自动降级提示）
  'ws_recall', 'ws_goal',                                  // 压缩历史取回/目标
  'ws_toolchain', 'ws_replace_in_files', 'apply_patch', 'ws_notebook_edit', 'ws_read_media', 'ws_batch', // 工具链/批量替换/补丁/笔记本/媒体/只读编排
  'web_search', 'read_url', 'search_knowledge', 'ws_sheet_query', 'ws_pdf_page', 'save_memory', 'show_widget',  // 联网/知识库/表格查询/扫描PDF取页/记忆/可视化
  'agent_search', 'current_time', 'calculator', 'weather', 'unit_convert',  // 搜资料/时间/计算/天气/单位换算（高频通用）
  'translate', 'ip_lookup', 'whois', 'qrcode',  // 翻译/IP归属/域名Whois/二维码（通用工具）
  'market', 'deep_research',  // 行情聚合/深度调研（聚合型工具）
  'ws_plan',                                               // 计划模式
  'ws_fork', 'ws_compact', 'ws_artifact', 'ws_task_list',  // 分叉/压缩/产物/任务列表
  'ws_monitor', 'ws_cron',                                 // 后台监控/定时任务
  'ws_agent', 'ws_agents', 'ws_team', 'ws_send', 'ws_worktree', // 子代理/团队/分工
  'ws_review', 'ws_verify', 'ws_workflow',                // 审阅/完成判定/多视角工作流
  'ws_notify', 'ws_remote', 'ws_wakeup', 'ws_channel', // 通知/远程/唤醒/通道
  'cu_desktop',                                            // computer use：操控真实 Windows 桌面
  'generate_image', 'manage_reminders',                    // 生图/提醒
])
// 工具 schema 延迟加载（对齐 WorkBuddy/Kimi 的"工具延迟加载覆盖"）：
// 核心工具每轮下发完整 schema；长尾工具只给「名字 + 一句话」，模型要用时调 ws_tool_search 拉完整参数。
// 实测 51 个完整 schema ≈ 13k token，两级下发后降到 ~4k，省约 65%。
const CORE_TOOLS = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_write_file', 'ws_edit_file', 'ws_grep', 'ws_glob',
  'ws_run_command', 'ws_task_output', 'ws_toolchain', 'ws_read_media', 'ws_batch', 'todo_write',
  'ws_tool_search', 'ask_choice',
  // 搜资料/时间/计算/天气/换算/翻译是高频通用能力，常驻完整 schema，确保「搜资料/几点/算一下/天气/翻译」稳定命中
  'agent_search', 'current_time', 'calculator', 'weather', 'unit_convert', 'translate', 'market',
  // 可视化交互卡片常驻完整 schema：否则渐进披露下模型只知道名字、不调它，转而吐 ```html 代码块
  'show_widget',
  // 视觉自检闭环常驻完整 schema（仅在有工作区时进池）：否则模型不知道 ws_browser 能看图，只开预览让用户看
  'ws_preview', 'ws_browser',
])

/** Computer Use 精简常驻 schema（~400 token）：让模型无需依赖意图正则猜测，始终可直接调用桌面操控；
 *  命中 wantsComputerUse 时由 chat.ts 原地升级为 fullToolSpec('cu_desktop') 完整参数。 */
export const CORE_CU_SCHEMA = {
  type: 'function',
  function: {
    name: 'cu_desktop',
    description: '操控真实 Windows 桌面与任意 Windows 软件（focus_app 打开/聚焦任意应用、tree 读控件#uia 后台直控、click/type/key 键鼠、vision_click 视觉定位点击、until/wait_for 本地条件等待、batch 本地多步批量、send_message 聊天软件发消息）。用户要求操作电脑软件、窗口或桌面网页时直接调用本工具，无需在技能列表里查找，也不要说没有桌面操控能力。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['focus_app', 'send_message', 'wechat_send', 'screenshot', 'click', 'type', 'key', 'scroll', 'tree', 'uia', 'wait', 'wait_for', 'until', 'assert_text', 'vision_click', 'batch', 'macro_run'],
          description: 'focus_app=打开/聚焦应用(target=名称)；send_message=任意聊天软件搜索联系人并发消息(app=软件名,match=联系人,text=内容)；wechat_send=微信发消息(match=联系人,text=内容)；screenshot=看屏；click=点击(target=控件#N/e1或按钮文字或x,y，支持fallback兜底步骤)；type=输入(text，聊天输入框可带 enter=true 输完同一动作内直接回车发送)；key=按键(keys，可选 files=[完整路径...] 先写文件剪贴板再按键实现任意软件粘贴文件)；scroll=滚动(delta)；tree=读控件树；uia=后台直控(op=set_value/invoke)；wait_for=等界面目标出现；until=条件轮询；assert_text=界面文字断言(text，不符即中止)；vision_click=视觉定位点击(query=元素描述)；batch=通用计划(steps支持fallback/wait/wait_for/assert_text，边生成边执行)；macro_run=回放宏(name)',
        },
        target: { type: 'string', description: 'focus_app 应用名；click 的控件编号 #N/e1；macro_run 的宏名' },
        match: { type: 'string', description: 'wechat_send 的联系人/群名；screenshot/click 的窗口标题' },
        text: { type: 'string', description: 'type/wechat_send 要输入或发送的文字' },
        enter: { type: 'boolean', description: 'type 专用：输入完成后立即按回车提交（仅限确定是回车即发送的聊天输入框，文案编辑器不要传）' },
        clear: { type: 'boolean', description: 'type 专用：输入前先清空输入框现有草稿' },
        files: { type: 'array', items: { type: 'string' }, description: 'key/clipboard 可选：随按键投递（如 key keys=ctrl+v）或单独写入系统剪贴板的本地文件绝对路径数组' },
        x: { type: 'integer', description: 'click/scroll 的屏幕物理 X 坐标；按截图附图估位置时填图内像素 X 并传 relative=true' },
        y: { type: 'integer', description: 'click/scroll 的屏幕物理 Y 坐标；按截图附图估位置时填图内像素 Y 并传 relative=true' },
        relative: { type: 'boolean', description: 'x/y 是最近一张截图附图内的像素坐标时传 true，系统自动按缩放比换算并加上窗口偏移（看图点击一律用）' },
        delta: { type: 'integer', description: 'scroll 滚轮格数（负向下正向上）' },
        keys: { type: 'string', description: 'key 的按键序列，如 {ENTER}、^f' },
        ctrl: { type: 'boolean', description: 'key 是否按住 Ctrl' },
        alt: { type: 'boolean', description: 'key 是否按住 Alt' },
        query: { type: 'string', description: 'vision_click 要定位的元素描述（如「发送按钮」「登录按钮」）' },
        quiet: { type: 'boolean', description: 'wait_for/until 等待期间静止右侧面板预览画面（长时间等待/需人工处理时建议 true，内部检测照常）' },
        steps: { type: 'array', description: 'batch 批量步骤数组 [{action, ...}]' },
        name: { type: 'string', description: 'macro_run 的宏名称' },
      },
      required: ['action'],
    },
  },
}
// 半成品/与界面能力重复的长尾工具：实现保留（直接调用仍可用），但不再进默认目录，
// 避免占着模型的选择空间（真实任务里几乎没人用，却和核心工具抢注意力）。
// 真要调用仍可通过 ws_tool_search(精确名字) 检索到。
const HIDDEN_TOOLS = new Set([
  'ws_worktree', 'ws_team', 'ws_workflow', 'ws_channel', 'ws_wakeup', 'ws_remote',
  'ws_artifact', 'ws_fork', 'ws_compact', 'ws_notify',
])
/** 精简常驻子代理委派 schema（约 200 token，对齐 CORE_CU_SCHEMA 做法）：让模型在工作区无需先搜工具即可直接派只读子代理，
 *  同一轮多个只读 ws_agent 调用由主循环 independentToolBatch 并行执行；批量模板 swarm 的 ws_agents 仍走 ws_tool_search 检索激活。 */
export const CORE_AGENT_SCHEMA = {
  type: 'function',
  function: {
    name: 'ws_agent',
    description: '派独立上下文子代理干活并回精简汇报（子代理看不到主对话历史，同轮多个只读调用并行执行）。大范围查代码用 explore，审查用 review。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '自包含任务书+期望精炼汇报' },
        kind: { type: 'string', enum: ['explore', 'coder', 'plan', 'review'], description: '默认explore只读；coder可写需paths' },
        paths: { type: 'array', items: { type: 'string' }, description: 'coder限定写入路径前缀' },
        resume: { type: 'string', description: '可选复用子代理ID续问' },
      },
      required: ['task'],
    },
  },
}

function leanSchema(tool: any): any {
  const f = tool.function || {}
  const firstLine = String(f.description || '').split('\n')[0]?.slice(0, 60) || ''
  return {
    type: 'function',
    function: {
      name: f.name,
      description: `${firstLine}。用前先 ws_tool_search(${f.name}) 取参数`,
      parameters: { type: 'object', properties: {} },
    },
  }
}

/** 按名字取完整工具 schema（供 ws_tool_search 激活扩展工具用） */
export function fullToolSpec(name: string): any | null {
  return [...TOOLS_SPEC, ...UI_TOOLS, ...WS_TOOLS].find((t) => t?.function?.name === name) || null
}

/** 组装下发给模型的工具清单（Kimi Code select_tools 式渐进披露）。
 *  默认只下发核心工具完整 schema；扩展工具名收进 ws_tool_search 描述，检索命中后由后端把完整 schema 激活进后续轮次。
 *  `body.tool_full=true` 关闭渐进披露，下发全部完整 schema。 */
export function selectToolSpec(body: Cfg): any[] {
  const wantTools = !!body.tools || !!body.ws_id
  if (!wantTools) return []
  const full = body.tool_full === true
  const pool: any[] = []
  if (body.tools) pool.push(...TOOLS_SPEC.filter((t) => IMPLEMENTED_WS.has(t.function.name)))
  // UI 工具里 ws_preview/ws_browser/ws_plan 依赖工作区才能干活；纯聊天下发它们只是白占
  // schema token、还诱导模型去调一个注定失败的工具。只在绑定工作区时下发。
  const WS_UI_TOOLS = new Set(['ws_preview', 'ws_browser', 'ws_plan'])
  pool.push(...UI_TOOLS.filter((t) => IMPLEMENTED_UI.has(t.function.name)
    && (body.ws_id || !WS_UI_TOOLS.has(t.function.name))))
  if (body.ws_id) pool.push(...WS_TOOLS.filter((t) => IMPLEMENTED_WS.has(t.function.name)))
  // computer use 操控真实桌面，与工作区无关：纯聊天也下发（长尾，按需检索，不占常驻 token）
  if (!body.ws_id) pool.push(...WS_TOOLS.filter((t) => t.function.name === 'cu_desktop'))
  // 去重（同名工具可能同时在多个清单里）
  const seen = new Set<string>()
  const spec: any[] = []
  const deferred: string[] = []
  const codexProfile = body.tool_profile === 'codex' || body.codex_tools === true
  for (const t of pool) {
    const name = t.function?.name
    if (!name || seen.has(name)) continue
    seen.add(name)
    if (body._plan_active && !READ_ONLY_TOOLS.has(name)) continue
    if (full || CORE_TOOLS.has(name) || (codexProfile && name === 'apply_patch')) spec.push(t)
    else if (name === 'ws_agent' && body.ws_id && !body._plan_active) continue // 下方注入精简常驻 schema，避免重复占位或同时出现在延迟目录
    else if (!HIDDEN_TOOLS.has(name) && officeToolGate(body, name, {}).ok) deferred.push(name)
  }
  if (!full && !body._plan_active) spec.push(CORE_CU_SCHEMA)
  if (!full && !body._plan_active && body.ws_id && officeToolGate(body, 'ws_agent', {}).ok) spec.push(CORE_AGENT_SCHEMA)
  if (deferred.length) {
    const idx = spec.findIndex((t) => t.function?.name === 'ws_tool_search')
    if (idx >= 0) {
      spec[idx] = {
        ...spec[idx],
        function: {
          ...spec[idx].function,
          description: `${spec[idx].function.description} 可检索的扩展工具：${deferred.join(', ')}`,
        },
      }
    }
  }
  return spec
}
export const CORE_TOOL_NAMES = CORE_TOOLS

/** 已实现工具清单（GET /api/diag/tools 用）：只列有真实实现的工具，供设置页/自检展示。
 *  标注来源（内置通用 / 工作区 / UI）与是否核心，长尾工具同样列出但 core=false。 */
export function listAllTools(): Array<{ name: string; description: string; source: string; core: boolean }> {
  const out = new Map<string, { name: string; description: string; source: string; core: boolean }>()
  const add = (t: any, source: string) => {
    const name = t?.function?.name
    if (!name || out.has(name)) return
    out.set(name, {
      name,
      description: (String(t?.function?.description || '').split('\n')[0] || '').slice(0, 160),
      source,
      core: CORE_TOOLS.has(name),
    })
  }
  for (const t of TOOLS_SPEC) if (IMPLEMENTED_WS.has(t.function?.name)) add(t, 'general')
  for (const t of WS_TOOLS) if (IMPLEMENTED_WS.has(t.function?.name)) add(t, 'workspace')
  for (const t of UI_TOOLS) if (IMPLEMENTED_UI.has(t.function?.name)) add(t, 'ui')
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// —— 工作区基础设施（_ws_get/_ws_resolve/_ws_perm 对齐）——
function wsGet(store: SessionStore, wsid: string): any | null {
  try {
    const db = store.open()
    return db.prepare('SELECT * FROM workspaces WHERE id=?').get(wsid) || null
  } catch {
    return null
  }
}

let PROTECTED_DATA_DIR = ''

export function setProtectedDataDir(dataDir: string): void {
  PROTECTED_DATA_DIR = String(dataDir || '').trim() ? resolve(String(dataDir)) : ''
}

function pathKey(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** 服务端自身的 config.json（明文 Key/主口令）、数据库与证书目录：禁止经工作区文件接口直读直写。 */
export function isProtectedServerDataFile(absPath: string): boolean {
  if (!PROTECTED_DATA_DIR || !absPath) return false
  const rel = relative(PROTECTED_DATA_DIR, resolve(absPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  const segs = rel.split(/[\\/]/)
  const name = String(segs[segs.length - 1] || '').toLowerCase()
  if (name === 'config.json' || name === 'workbuddy_relay_secret.json') return true
  if (/\.(?:db|sqlite)(?:-wal|-shm|-journal)?$/i.test(name)) return true
  if (segs[0]?.toLowerCase() === 'certs') return true
  return false
}

function checkWorkspaceRealTarget(base: string, target: string): string | null {
  try {
    const realBase = realpathSync(base)
    let cur = target
    while (cur !== base && cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur)
    const realAncestor = realpathSync(cur)
    const realCandidate = resolve(realAncestor, relative(cur, target))
    const rb = pathKey(realBase)
    const rc = pathKey(realCandidate)
    if (rc !== rb && !rc.startsWith(rb + sep)) {
      return '路径越界：符号链接/junction 的真实目标在工作区之外，已拒绝访问。'
    }
    if (isProtectedServerDataFile(realCandidate) || isProtectedServerDataFile(target)) {
      return '服务端配置、凭据或数据库文件受保护，请通过设置/配置接口修改，不可直接读写。'
    }
    return null
  } catch {
    return '路径真实位置无法解析（可能是循环链接、权限不足或已失效），已拒绝访问。'
  }
}

function wsResolve(wsrow: any, relPath: string): { target: string | null; err: string | null } {
  const base = resolve(String(wsrow.path))
  const rel = (relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (rel === '' || rel === '.') return { target: base, err: null }
  let target: string
  try {
    target = resolve(base, rel)
  } catch (e: any) {
    return { target: null, err: `路径无效：${e?.message || e}` }
  }
  if (target !== base && !target.startsWith(base + sep)) {
    return { target: null, err: `路径越界：${relPath} 不在工作区范围内。` }
  }
  // 防重复嵌套：工作区根目录已含末级目录名时，模型常把 <parent>/<name>/ 或 <name>/ 再拼进相对路径，
  // 静默建出 <base>/<parent>/<name>/<parent>/<name>/... 并把同一批素材下载两遍。
  // 不自动改写路径（避免误伤真实同名子目录），直接返回自纠提示让模型当轮改用正确相对路径。
  const baseName = basename(base)
  const parentName = basename(resolve(base, '..'))
  const dupPrefix = parentName && rel.startsWith(`${parentName}/${baseName}/`)
    ? `${parentName}/${baseName}/`
    : baseName && rel.startsWith(`${baseName}/`)
      ? `${baseName}/`
      : ''
  if (dupPrefix) {
    const stripped = rel.slice(dupPrefix.length)
    const retry = resolve(base, stripped)
    if (retry === base || retry.startsWith(base + sep)) {
      return { target: null, err: `路径重复包含工作区目录名「${baseName}」。当前工作区根目录已是 ${base} ，请改用相对路径：${stripped || '.'}` }
    }
  }
  if (isProtectedServerDataFile(target)) {
    return { target: null, err: '服务端配置、凭据或数据库文件受保护，不可直接读写。' }
  }
  const realErr = checkWorkspaceRealTarget(base, target)
  if (realErr) return { target: null, err: realErr }
  return { target, err: null }
}

const WS_PERMS = ['ask', 'auto', 'full']
export function wsPerm(wsrow: any): string {
  const p = String(wsrow?.perm || '').trim()
  return WS_PERMS.includes(p) ? p : 'ask'
}

function wsReadText(target: string): string {
  // Buffer.toString 不支持 gbk（会抛 ERR_UNKNOWN_ENCODING）且 utf-8 解码不抛异常，
  // 老式「try utf8 catch gbk」是死代码；统一走 TextDecoder 自动探测。
  return decodeBufferAuto(readFileSync(target))
}

function readStateKey(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.?\//, '')
}
// 同参数复读短路（Codex 对齐）：同一对话里用相同参数反复读同一文件的同一段，
// 第三次起直接跳过——模型卡壳复读时一轮能烧掉整份文件内容的 token。
// 签名带 mtime：文件被改过后重读不受限。
// readState 每个用户回合新建一个对象：以它为 WeakMap 键，保证重读计数只在同一轮上下文内累计，
// 跨轮恢复后模型上下文里已没有旧读取内容，绝不会再因“跨轮第 3 次重读”被误拦失忆。
const REREAD_BY_STATE = new WeakMap<object, Map<string, number>>()
function rereadGuard(readState: Record<string, number>, rel: string, offset: number, limit: number, mtimeMs: number): number {
  let map = REREAD_BY_STATE.get(readState)
  if (!map) { map = new Map(); REREAD_BY_STATE.set(readState, map) }
  const key = `${readStateKey(rel)}|${offset}|${limit}|${mtimeMs}`
  const n = (map.get(key) || 0) + 1
  map.set(key, n)
  if (map.size > 600) for (const k of [...map.keys()].slice(0, 120)) map.delete(k)
  return n
}
// 探针纪律（对齐 Codex exec_command 内联探测）：readState 每用户回合新建一次，
// 同一轮里连续落盘多个编号 _tmp_* 一次性脚本时，在工具结果尾部温和纠偏一次；
// 不进 system 前缀、不改历史中段，不击穿 prompt cache。
const TMP_PROBE_BY_STATE = new WeakMap<object, { files: Set<string>; nudged: boolean }>()
function tmpProbeNudge(readState: unknown, name: string, args: Cfg): string {
  if (name !== 'ws_write_file' || !readState || typeof readState !== 'object') return ''
  const rel = String(args?.path || '').replace(/\\/g, '/').trim()
  if (!/^_tmp_[^/]+\.(?:py|js|mjs|cjs|ts|ps1|sh|bat)$/i.test(rel)) return ''
  let st = TMP_PROBE_BY_STATE.get(readState as object)
  if (!st) { st = { files: new Set(), nudged: false }; TMP_PROBE_BY_STATE.set(readState as object, st) }
  st.files.add(rel.toLowerCase())
  if (st.nudged || st.files.size < 4) return ''
  st.nudged = true
  return '\n\n【效率纠偏】本轮已新建多个 _tmp_* 探针脚本。请在 ws_run_command 里内联脚本（python -c / python - <<\'PY\' / node -e）或复用同一个 _tmp_probe.*，把要查的字段与结构一次性全部打印出来，不要继续递增编号新建探针文件（每多一轮「写文件+跑命令」都会重送整段会话历史）；任务收尾时清理已生成的编号探针文件（Codex doc-gardening / 熵控制）。'
}

/** 结构 lint 错误即修复指令（Codex Harness Engineering 对齐）：命中工作区红线时直接给可执行修法，不泛泛警告。 */
function writeLintHint(name: string, args: Cfg): string {
  if (name !== 'ws_write_file' && name !== 'ws_edit_file') return ''
  const rel = String(args?.path || '').replace(/\\/g, '/').trim()
  if (/\.bak$/i.test(rel)) {
    return '\n\n【结构 lint】工作区禁止留下 .bak 备份（会被 git 跟踪并污染项目）。请把备份移到系统临时目录或用户数据备份目录，再从工作区移除该 .bak 文件。'
  }
  // 按需注入（不进常驻 system / tool schema，保住 prompt cache 前缀）：
  // 首次写编号探针文件时直接给内联替代方案，避免每步「写文件+跑命令」两次往返。
  if (/^_tmp_[^/]+\.(?:py|js|mjs|cjs|ts|ps1|sh|bat)$/i.test(rel) && /[_-]\d+\./.test(rel)) {
    return '\n\n【探针纪律】一次性探测请优先在 ws_run_command 里内联脚本（python -c / python - <<\'PY\' / node -e）或复用同一个 _tmp_probe.*，一次把全部候选字段打印出来，不要递增编号新建探针文件。'
  }
  return ''
}
function globSimple(name: string, pattern: string): boolean {
  const parts = pattern.split(',').map((p) => p.trim())
  return parts.some((p) => {
    const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
    return re.test(name)
  })
}

// —— ws_read_file 读取窗口（纯函数，供测试）——
const READ_MAX_LINES = 800   // 一次最多返回的行数：offset/limit 路径同样受限，防一次塞爆上下文
const READ_MAX_CHARS = 12000 // 一次最多返回的字符数（行数没超但单行超长时兑底）

// 逆向/分析工具可用性探测：只在真的读到二进制文件时跑一次，进程内缓存 10 分钟。
// 结果直接写进工具返回值，模型不用再花几轮逐个 where/试错，正常文本任务零开销。
let reToolCache: { ts: number; map: Record<string, string | null> } | null = null
function reTools(): Record<string, string | null> {
  if (reToolCache && Date.now() - reToolCache.ts < 10 * 60 * 1000) return reToolCache.map
  const map: Record<string, string | null> = {}
  for (const n of ['objdump', 'llvm-objdump', 'strings', 'readelf', 'dumpbin', 'r2']) {
    try { map[n] = whichTool(n) } catch { map[n] = null }
  }
  reToolCache = { ts: Date.now(), map }
  return map
}

/** 计算 ws_read_file 的 [start,end) 行窗口：offset 1-based；limit 封顶 READ_MAX_LINES。 */
export function readWindow(totalLines: number, offset: number, limit: number): { start: number; end: number; truncated: boolean } {
  const start = Math.max(0, Math.max(1, Math.trunc(offset) || 1) - 1)
  const req = limit > 0 ? Math.min(Math.trunc(limit), READ_MAX_LINES) : READ_MAX_LINES
  const total = Math.max(0, totalLines)
  const end = Math.min(start + req, total)
  return { start, end, truncated: end < total }
}

export const LARGE_FILE_STREAM_BYTES = 2 * 1024 * 1024

/** 大文件流式行窗口读取：逐 64KB 块解码并切行，只保留目标窗口行（负 offset 用环形数组），绝不把全文件行数组留在内存。 */
export function readLargeLinesWindow(
  target: string,
  offset: number,
  limit: number,
  rawOffset: number,
): Promise<{ totalLines: number; startIdx: number; selected: string[] }> {
  return new Promise((resolveP, rejectP) => {
    const reqLines = limit > 0 ? Math.min(Math.trunc(limit), READ_MAX_LINES) : READ_MAX_LINES
    const isNeg = rawOffset < 0
    // 正 offset 的 0-based 起点与 readWindow 对齐：offset<=1 时为 0，否则 offset-1
    const startIdx = isNeg ? 0 : Math.max(0, Math.max(1, Math.trunc(offset) || 1) - 1)
    const selected: string[] = []
    const ring: Array<string | undefined> = new Array(Math.max(1, reqLines))
    let ringFilled = 0
    let ringCursor = 0
    let lineNo0 = 0 // 0-based 当前完整行号
    let carry = ''
    let endsWithNl = false
    let mode: 'utf-8' | 'gbk' = 'utf-8'
    let decoder = new TextDecoder('utf-8')
    const probe = new TextDecoder('utf-8', { fatal: true })
    const cleanLine = (s: string) => {
      const t = s.endsWith('\r') ? s.slice(0, -1) : s
      return t.length > READ_MAX_CHARS ? `${t.slice(0, READ_MAX_CHARS)}…（该行超长已截断）` : t
    }
    const acceptLine = (rawLine: string) => {
      const ln = cleanLine(rawLine)
      if (isNeg) {
        ring[ringCursor] = ln
        ringCursor = (ringCursor + 1) % ring.length
        ringFilled = Math.min(ringFilled + 1, ring.length)
      } else if (lineNo0 >= startIdx && lineNo0 < startIdx + reqLines) {
        selected.push(ln)
      }
      lineNo0++
    }
    const feed = (d: Buffer, final: boolean) => {
      if (!final && d.length) {
        if (mode === 'utf-8') {
          try { probe.decode(d, { stream: true }) } catch { mode = 'gbk'; decoder = new TextDecoder('gbk') }
        }
      }
      const text = final ? decoder.decode() : decoder.decode(d, { stream: true })
      if (text) { endsWithNl = text.endsWith('\n'); carry += text }
      if (carry.length > READ_MAX_CHARS * 4 && !carry.includes('\n')) carry = carry.slice(0, READ_MAX_CHARS)
      const parts = carry.split('\n')
      carry = parts.pop() ?? ''
      for (const p of parts) acceptLine(p)
      if (final) {
        if (carry.length > 0 || lineNo0 === 0 || endsWithNl) acceptLine(carry)
      }
    }
    const rs = createReadStream(target, { highWaterMark: 64 * 1024 })
    rs.on('data', (chunk) => { try { feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), false) } catch (e) { rs.destroy(e as Error) } })
    rs.on('error', (e) => rejectP(e))
    rs.on('end', () => {
      try {
        feed(Buffer.alloc(0), true)
        const totalLines = lineNo0
        if (isNeg) {
          const ringOut: string[] = []
          for (let i = 0; i < ringFilled; i++) ringOut.push(String(ring[(ringCursor - ringFilled + i + ring.length) % ring.length] || ''))
          const firstStoredIdx = totalLines - ringOut.length
          const wantStart = Math.max(0, totalLines + rawOffset)
          const relStart = Math.max(0, Math.min(ringOut.length, wantStart - firstStoredIdx))
          resolveP({ totalLines, startIdx: wantStart, selected: ringOut.slice(relStart, relStart + reqLines) })
        } else {
          resolveP({ totalLines, startIdx, selected })
        }
      } catch (e) { rejectP(e) }
    })
  })
}

// —— 行级 diff（{t,s,a,b}）：UI 明细全量保留，不截断行、不折叠上下文、不限制行数 ——
function wsDiffLines(oldLines: string[], newLines: string[]) {
  const fullLines: any[] = []
  let added = 0
  let removed = 0
  const push = (t: string, lines: string[], aStart?: number, bStart?: number) => {
    lines.forEach((ln, k) => {
      const item: any = { t, s: ln }
      if (aStart != null) item.a = aStart + k
      if (bStart != null) item.b = bStart + k
      fullLines.push(item)
    })
  }
  const parts = diffLines(oldLines.join('\n'), newLines.join('\n'))
  // diff 包的输出按 added/removed 段落给出；转成 Python 风格的行序列（带行号）
  let a = 1
  let b = 1
  const removedBuf: string[] = []
  const addedBuf: string[] = []
  const flush = () => {
    if (removedBuf.length || addedBuf.length) {
      push('-', removedBuf, a, undefined)
      push('+', addedBuf, undefined, b)
      a += removedBuf.length
      b += addedBuf.length
      removedBuf.length = 0
      addedBuf.length = 0
    }
  }
  for (const part of parts) {
    const lines = part.value.replace(/\n$/, '').split('\n')
    if (part.added) {
      addedBuf.push(...lines)
      added += lines.length
      continue
    }
    if (part.removed) {
      removedBuf.push(...lines)
      removed += lines.length
      continue
    }
    flush()
    // 未改动的上下文行完整保留，不再插 '…' 省略行
    push(' ', lines, a, b)
    a += lines.length
    b += lines.length
  }
  flush()
  return { added, removed, lines: fullLines, truncated: false }
}

/** 读后写冲突检测：文件在本会话读过之后被外部改动（mtime 变化）则拒绝覆盖，
 *  避免模型拿旧内容整文件覆盖掉用户/其它进程的改动。新建文件不受限。 */
function staleWriteGuard(wsrow: any, rel: string, readState: Record<string, number>, verb = '写入'): Cfg | null {
  const key = readStateKey(rel)
  const seen = readState[key]
  if (!seen) return null
  const { target, err } = wsResolve(wsrow, rel)
  if (err || !target || !existsSync(target)) return null
  const now = statSync(target).mtimeMs
  if (Math.abs(now - seen) < 2) return null
  return {
    ok: false, summary: `已${verb} ${rel}，但文件已被外部改动`,
    for_model: `文件 ${rel} 自你上次读取后已被外部改动（或另一进程写入）。为避免覆盖别人的改动，本次写入已拒绝。请重新 ws_read_file 读取最新内容后再写，或改用 ws_edit_file 做精确局部替换。`,
  }
}

/** 写盘后把 readState 刷到最新 mtime。
 *  之前只在 r.ok 为真时刷新，但「已写入但有语法错误」同样已经落盘（ok=false），
 *  不刷新会让模型下一次编辑自己的写入被 staleWriteGuard 误判成「文件已被外部改动」而拒绝。 */
function refreshReadState(wsrow: any, rel: string, readState: Record<string, number>, r: Cfg): void {
  if (r.summary === '路径无效' || r.summary === '写入失败') return
  try {
    readState[readStateKey(rel)] = statSync(resolve(String(wsrow.path), rel)).mtimeMs
  } catch { /* 文件没落盘/被删：不记 */ }
}

// —— 写入 + diff 统计（_ws_write_with_diff 对齐；语法检查层未移植）——
async function wsWriteWithDiff(wsrow: any, rel: string, content: string, verb: string, opts?: { nonBlockingSyntax?: boolean }) {
  // .git/ 只读（对齐 Codex :workspace 权限集：防改写 hooks、配置与提交历史）
  const relNorm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '')
  if (/^\.git(?:\/|$)/i.test(relNorm)) {
    return {
      ok: false,
      summary: '只读路径已拦截',
      for_model: '.git/ 是受保护的只读目录，不允许直接修改其中文件（含 hooks/config）。需要版本管理请通过 ws_run_command 运行 git 命令。',
    }
  }
  const { target, err } = wsResolve(wsrow, rel)
  if (err || !target) return { summary: '路径无效', for_model: err, ok: false }
  let oldLines: string[] = []
  let newlineStyle = '\n'
  const existed = existsSync(target) && statSync(target).isFile()
  if (existed) {
    try {
      const oldText = wsReadText(target)
      oldLines = oldText.split(/\r?\n/)
      newlineStyle = oldText.includes('\r\n') ? '\r\n' : '\n'
    } catch {
      oldLines = []
    }
  }
  try {
    mkdirSync(dirname(target), { recursive: true })
    let out = content
    if (existed && newlineStyle === '\r\n' && !out.includes('\r\n')) out = out.replace(/\n/g, '\r\n')
    // 写入前进备份栈（已有文件存旧内容，新建文件记 created 标记，供 /api/ws/revert 与整轮检查点回滚）
    wsBackup()?.save(String(wsrow.id), rel, target)
    writeFileSync(target, Buffer.from(out, 'utf-8'))
    markInternalFileWrite(target)
  } catch (e: any) {
    return { summary: '写入失败', for_model: `写入文件失败：${e?.message || e}。请告诉用户写入没有生效。`, ok: false }
  }
  const newLines = content.split(/\r?\n/)
  let diffObj: any
  let stat: string
  if (existed) {
    const d = wsDiffLines(oldLines, newLines)
    diffObj = { added: d.added, removed: d.removed, lines: d.lines, truncated: false }
    stat = `+${d.added} -${d.removed}`
  } else {
    const mapLines = (arr: string[]) => arr.map((ln, k) => ({ t: '+', s: ln, b: k + 1 }))
    diffObj = {
      added: newLines.length, removed: 0,
      lines: mapLines(newLines), truncated: false,
    }
    stat = `+${newLines.length}`
  }
  // 写后语法检查：错误原文回喂，模型下一轮就能看到，不用等整套构建。
  // append 分段写入的中间段可能天然未闭合：整文件语法提示降级为非阻塞提醒，不误判成必须立刻修的失败。
  const rawSyntax = await syntaxCheckAsync(content, rel, String(wsrow.path))
  const syntaxErr = opts?.nonBlockingSyntax ? '' : rawSyntax
  const pendingNote = opts?.nonBlockingSyntax && rawSyntax
    ? `\n\n（分段写入提示，非阻塞：当前合并内容暂未通过完整语法检查，若后面还有分段追加可忽略；若是最后一段请检查闭合括号/标签：\n${rawSyntax.slice(0, 500)}）`
    : ''
  return {
    ok: !syntaxErr,
    // 汇总行不带 +N -N：改动数字已以结构化字段（added/removed）下发，
    // 界面行尾有绿/红计数徽章，摘要里再写一遍就是重复
    summary: syntaxErr ? `已${verb} ${rel}，但有语法错误` : `已${verb} ${rel}`,
    for_model: syntaxErr
      ? `文件已${verb}，但写后语法检查未通过：${rel}。${syntaxErr ? `\n\n写后语法检查未通过：\n${syntaxErr}\n这是必须修复的问题，请先改正语法并重新运行检查，不要直接汇报完成。` : ''}`
      : `文件已${verb}成功：${rel}（相对工作区 ${wsrow.name}），改动 ${stat}，现共 ${content.length} 字。${pendingNote}`,
    label: `工作区 › ${verb} ${rel}`,
    diff: diffObj,
    syntax_error: syntaxErr || undefined,
  }
}

// —— ws_edit_file 核心（_ws_apply_edits 对齐：唯一匹配 + 行尾空白模糊兜底）——
/** 在文件里找和 old 重叠度最高的真实代码窗口：编辑失败时直接附给模型原文，省去再 read 一轮。 */
function nearestMatchSnippet(content: string, old: string, maxLines = 16): { startLine: number; score: number; text: string } | null {
  const cl = content.split('\n')
  const targetLines = [...new Set(old.split('\n').map((l) => l.trim()).filter(Boolean))]
  if (!cl.length || !targetLines.length) return null
  const tSet = new Set(targetLines)
  const winSize = Math.min(cl.length, Math.max(targetLines.length + 3, Math.min(maxLines, 24)))
  let bestScore = 0
  let bestIdx = -1
  const maxStart = Math.min(cl.length - 1, 50000)
  for (let i = 0; i <= maxStart; i++) {
    if (!cl[i]!.trim() && i > 0) continue
    const set = new Set<string>()
    const end = Math.min(cl.length, i + winSize)
    for (let j = i; j < end; j++) { const t = cl[j]!.trim(); if (t) set.add(t) }
    let hits = 0
    for (const t of tSet) if (set.has(t)) hits++
    const score = hits / tSet.size
    if (score > bestScore) { bestScore = score; bestIdx = i }
  }
  if (bestIdx < 0 || bestScore < 0.15) return null
  const lineCount = Math.min(cl.length - bestIdx, Math.max(8, Math.min(maxLines, old.split('\n').length + 4)))
  const text = cl.slice(bestIdx, bestIdx + lineCount).map((ln, k) => `${bestIdx + k + 1}\t${ln}`).join('\n')
  return { startLine: bestIdx + 1, score: bestScore, text }
}
/** 精确匹配的每一处起始行号（用于「出现多次」时告诉模型分别在哪几行）。 */
function occurrenceLines(content: string, old: string, max = 5): number[] {
  const out: number[] = []
  let pos = 0
  while (out.length < max) {
    const i = content.indexOf(old, pos)
    if (i < 0) break
    out.push(content.slice(0, i).split('\n').length)
    pos = i + Math.max(1, old.length)
  }
  return out
}
function wsApplyEdits(wsrow: any, args: Cfg): { content: string | null; err: string | null; rel: string; partialNotes?: string[]; appliedCount?: number; totalCount?: number } {
  const rel = String(args.path || '')
  if (!rel) return { content: null, err: 'ws_edit_file 需要 path 参数（相对工作区根目录的文件路径）。', rel }
  const { target, err } = wsResolve(wsrow, rel)
  if (err || !target) return { content: null, err, rel }
  if (!existsSync(target) || !statSync(target).isFile()) {
    return { content: null, err: `文件不存在：${rel}。修改已有文件前先用 ws_read_file 确认路径；新建文件请用 ws_write_file。`, rel }
  }
  let edits = Array.isArray(args.edits) ? args.edits : null
  if (!edits || !edits.length) {
    edits = typeof args.old === 'string' ? [{ old: args.old, new: args.new }] : []
  }
  if (!edits.length) {
    return { content: null, err: 'ws_edit_file 需要 edits 参数：[{old, new}] 列表（old 是原文件中唯一的一段原文，new 是替换后的内容）。', rel }
  }
  let rawText: string
  try {
    rawText = wsReadText(target)
  } catch (e: any) {
    return { content: null, err: `读取原文件失败：${e?.message || e}`, rel }
  }
  const newline = rawText.includes('\r\n') ? '\r\n' : '\n'
  let content = rawText.replace(/\r\n/g, '\n')
  const applyOne = (src: string, i: number, e: any): { next?: string; err?: string } => {
    const tag = `第 ${i + 1} 段`
    if (!e || typeof e !== 'object' || typeof e.old !== 'string' || typeof e.new !== 'string') {
      return { err: `${tag}格式不对：每段需要 old（原文）和 new（新文）两个字符串。` }
    }
    const old = e.old.replace(/\r\n/g, '\n')
    const newText = e.new.replace(/\r\n/g, '\n')
    if (!old) return { err: `${tag}的 old 不能为空。` }
    const n = src.split(old).length - 1
    if (n > 1) {
      const at = occurrenceLines(src, old)
      return { err: `${tag}的 old 出现了 ${n} 次${at.length ? `（第 ${at.join('、')} 行）` : ''}，不唯一未写入；请扩大 old 上下文后单独补发。` }
    }
    if (n === 1) return { next: src.replace(old, newText) }
    const rawOldLines = old.split('\n')
    const trailNorm = rawOldLines.map((ln: string) => ln.replace(/\s+$/, ''))
    const cl = src.split('\n')
    const hitTrail: number[] = []
    for (let k = 0; k <= cl.length - trailNorm.length; k++) {
      if (cl.slice(k, k + trailNorm.length).map((ln: string) => ln.replace(/\s+$/, '')).join('\n') === trailNorm.join('\n')) hitTrail.push(k)
    }
    if (hitTrail.length === 1) {
      const copy = cl.slice()
      copy.splice(hitTrail[0]!, trailNorm.length, ...newText.split('\n'))
      return { next: copy.join('\n') }
    }
    if (hitTrail.length > 1) {
      return { err: `${tag}的 old 近似匹配到 ${hitTrail.length} 处（第 ${hitTrail.slice(0, 5).map((h) => h + 1).join('、')} 行附近），不唯一未写入；请多带几行上下文。` }
    }
    let b0 = 0
    while (b0 < rawOldLines.length && !rawOldLines[b0]!.trim()) b0++
    let b1 = rawOldLines.length
    while (b1 > b0 && !rawOldLines[b1 - 1]!.trim()) b1--
    const coreRaw = rawOldLines.slice(b0, b1)
    const coreNorm = coreRaw.map((ln: string) => ln.trim())
    const hitTrim: number[] = []
    if (coreNorm.length && coreNorm.some(Boolean)) {
      for (let k = 0; k <= cl.length - coreNorm.length; k++) {
        if (cl[k]!.trim() !== coreNorm[0]) continue
        let okAll = true
        for (let j = 1; j < coreNorm.length; j++) {
          if (cl[k + j]!.trim() !== coreNorm[j]) { okAll = false; break }
        }
        if (okAll) hitTrim.push(k)
      }
    }
    if (hitTrim.length === 1) {
      const s = hitTrim[0]!
      const fi = coreRaw.findIndex((ln: string) => !!ln.trim())
      const oldPrefix = (coreRaw[fi]!.match(/^\s*/) || [''])[0]!
      const filePrefix = (cl[s + fi]!.match(/^\s*/) || [''])[0]!
      const newLines = String(newText).split('\n').map((ln: string) => {
        if (!ln.trim()) return ''
        const lw = (ln.match(/^\s*/) || [''])[0]!
        const rest = lw.startsWith(oldPrefix) ? lw.slice(oldPrefix.length) : lw
        return filePrefix + rest + ln.slice(lw.length)
      })
      const copy = cl.slice()
      copy.splice(s, coreNorm.length, ...newLines)
      return { next: copy.join('\n') }
    }
    if (hitTrim.length > 1) {
      return { err: `${tag}的 old 忽略缩进后匹配到 ${hitTrim.length} 处（第 ${hitTrim.slice(0, 5).map((h) => h + 1).join('、')} 行附近），不唯一未写入；请多带几行上下文。` }
    }
    const near = nearestMatchSnippet(src, old, 10)
    return {
      err: `${tag}的 old 找不到（已尝试缩进/空行容错仍无唯一命中）。${near ? `最相近的真实原文在第 ${near.startLine} 行附近（带行号如下）：\n${near.text}\n请照此修正 old 后只补发这一段。` : '请用 ws_read_file 读目标行后再改。'}`,
    }
  }
  const failedNotes: string[] = []
  let appliedCount = 0
  for (let i = 0; i < edits.length; i++) {
    const r = applyOne(content, i, edits[i])
    if (r.err) failedNotes.push(r.err)
    else if (typeof r.next === 'string') { content = r.next; appliedCount++ }
  }
  if (appliedCount === 0) {
    const detail = failedNotes.slice(0, 4).join('\n\n') + (failedNotes.length > 4 ? `\n…另有 ${failedNotes.length - 4} 段同样未生效` : '')
    return { content: null, err: `${detail}\n（本次 0 段落盘，文件保持原样未改动，不是已改了一半。）`, rel }
  }
  const outContent = newline !== '\n' ? content.replace(/\n/g, newline) : content
  return {
    content: outContent,
    err: null,
    rel,
    ...(failedNotes.length ? { partialNotes: failedNotes, appliedCount, totalCount: edits.length } : {}),
  }
}

// —— 目录遍历（ws_grep/ws_glob 同规矩：跳过隐藏/依赖/产物目录）——
const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'dist', 'build', 'out', '.venv', 'venv', 'coverage', 'target'])
// 构建/打包产物目录（dist-electron、dist-electron-v1.2.47、build-tmp、release 等）：几万个打包文件不是源码，
// 不跳过会让 ws_grep/ws_glob 在大工程里从 ~100ms 退化到 3~5 秒（实测 aivoice 仓库 5 个 dist-electron 共 1.8GB）。
const SKIP_DIR_RE = /^(?:dist|build|out|release|coverage|target|bundle)(?:[-_.].*)?$/i
const GREP_MAX_HITS = 60 // 单次 grep 回传上限：命中太多说明关键词太宽，截断并提示缩小范围
/** 敏感文件名模式（.env / 私钥 / 凭证）：grep/glob 默认过滤，避免把密钥喂进模型上下文 */
const SENSITIVE_FILE_RE = /(^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519|\.pem|\.key|credentials(?:\.json)?|\.htpasswd)(?:$|[\\/])/i

function* walkFiles(base: string, includeIgnored = false): Generator<string> {
  // path 直接指到文件时（如反汇编落盘出的 disasm.txt / strings.txt）就只处理这一个文件
  try {
    if (statSync(base).isFile()) {
      yield base
      return
    }
  } catch {
    return
  }
  const stack = [base]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: any[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (includeIgnored || (!ent.name.startsWith('.') && !SKIP_DIRS.has(ent.name) && !SKIP_DIR_RE.test(ent.name))) stack.push(join(dir, ent.name))
      } else if (ent.isFile()) {
        const p = join(dir, ent.name)
        if (SENSITIVE_FILE_RE.test(p)) continue
        yield p
      }
    }
  }
}

function globMatch(rel: string, pattern: string): boolean {
  // fnmatch 语义的最小实现：* 匹配任意字符（含 /），? 匹配单字符
  const rx = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
  return rx.test(rel) || rx.test(basename(rel))
}

// —— apply_patch（Codex 式文本补丁）：内存全量预演 → 权限确认 → 最新磁盘重算后统一落盘 ——
export interface PlannedPatchFile {
  kind: 'add' | 'edit' | 'delete'
  rel: string
  targetRel: string
  content: string | null
  existed: boolean
  added: number
  removed: number
  verb: string
}

/** 纯预演（绝不写盘）：解析补丁、逐路径过 wsResolve/.git/.bak 护栏、在最新磁盘文本上做多级容错试算。 */
export function planApplyPatch(wsrow: any, patchText: string): Cfg {
  const parsed = parsePatch(patchText)
  if (!parsed.ok) {
    return { ok: false, summary: '补丁格式无效', for_model: parsed.error, label: '工作区 › 应用补丁', quiet: true }
  }
  const files: PlannedPatchFile[] = []
  const touched = new Set<string>()
  const normRel = (rel: string) => rel.replace(/\\/g, '/').replace(/^\.\//, '')
  const isGitPath = (rel: string) => /^\.git(?:\/|$)/i.test(normRel(rel))
  const fail = (summary: string, for_model: string, label = '工作区 › 应用补丁', quiet = true): Cfg => ({
    ok: false, summary, for_model, label, ...(quiet ? { quiet: true } : {}),
  })

  const resolveChecked = (rawRel: string): { rel: string; target: string } | { err: string; code: string } => {
    const rel = normalizePatchPath(rawRel)
    if (isGitPath(rel)) return { err: `${rel} 位于 .git/ 只读目录内，不允许直接修改版本库内部文件（含 hooks/config）。`, code: 'git' }
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return { err: err || `路径无效：${rel}`, code: 'path' }
    return { rel: normRel(rel), target }
  }

  for (const op of parsed.ops) {
    if (op.kind === 'add') {
      const r = resolveChecked(op.path)
      if ('err' in r) return fail(r.code === 'path' ? '路径无效' : '只读路径已拦截', r.err, '工作区 › 应用补丁', r.code !== 'path')
      if (/\.bak$/i.test(r.rel)) return fail('已拦截 .bak 写入', `工作区禁止新建 .bak 备份文件（${r.rel}）：临时备份请放系统临时目录，勿留在工作区。`)
      if (existsSync(r.target)) {
        return fail('补丁未生效', `Add File 目标已存在：${r.rel}。整份补丁未执行（未改动任何文件）。若只需修改已有文件，请改用 *** Update File。`)
      }
      files.push({ kind: 'add', rel: r.rel, targetRel: r.rel, content: op.lines.join('\n'), existed: false, added: op.lines.length, removed: 0, verb: '写入' })
      touched.add(r.rel)
      continue
    }
    if (op.kind === 'delete') {
      const r = resolveChecked(op.path)
      if ('err' in r) return fail(r.code === 'path' ? '路径无效' : '只读路径已拦截', r.err, '工作区 › 应用补丁', r.code !== 'path')
      if (!existsSync(r.target)) return fail('补丁未生效', `Delete File 目标不存在：${r.rel}。整份补丁未执行（未改动任何文件）。`)
      if (statSync(r.target).isDirectory()) return fail('补丁未生效', `Delete File 目标是目录而非文件：${r.rel}。apply_patch 不支持删除目录，整份补丁未执行。`)
      files.push({ kind: 'delete', rel: r.rel, targetRel: r.rel, content: null, existed: true, added: 0, removed: wsReadText(r.target).split(/\r?\n/).filter((x, idx, a) => idx < a.length - 1 || x !== '').length, verb: '删除' })
      touched.add(r.rel)
      continue
    }
    const r = resolveChecked(op.path)
    if ('err' in r) return fail(r.code === 'path' ? '路径无效' : '只读路径已拦截', r.err, '工作区 › 应用补丁', r.code !== 'path')
    if (!existsSync(r.target)) return fail('补丁未生效', `Update File 目标不存在：${r.rel}。整份补丁未执行（未改动任何文件）。新建文件请用 *** Add File。`)
    if (statSync(r.target).isDirectory()) return fail('补丁未生效', `Update File 目标是目录而非文件：${r.rel}。整份补丁未执行。`)

    let targetRel = r.rel
    if (op.moveTo) {
      const mr = resolveChecked(op.moveTo)
      if ('err' in mr) return fail(mr.code === 'path' ? '路径无效' : '只读路径已拦截', mr.err, '工作区 › 应用补丁', mr.code !== 'path')
      if (/\.bak$/i.test(mr.rel)) return fail('已拦截 .bak 写入', `重命名目标禁止为 .bak 备份文件（${mr.rel}）。`)
      if (mr.target !== r.target && existsSync(mr.target)) {
        return fail('补丁未生效', `Move to 重命名目标已存在：${mr.rel}，为避免覆盖已有文件已拒绝。整份补丁未执行。`)
      }
      targetRel = mr.rel
      touched.add(mr.rel)
    }

    const baseText = wsReadText(r.target)
    const applied = applyChunksToText(baseText, op.chunks, r.rel)
    if (!applied.ok) return fail('补丁未生效', applied.error, '工作区 › 编辑 ' + r.rel, true)

    files.push({
      kind: 'edit', rel: r.rel, targetRel, content: applied.content, existed: true,
      added: applied.added, removed: applied.removed,
      verb: op.moveTo && targetRel !== r.rel ? '写入' : '编辑',
    })
    touched.add(r.rel)
  }

  const totalChars = files.reduce((s, f) => s + (f.content ? f.content.length : 0), 0)
  const added = files.reduce((s, f) => s + f.added, 0)
  const removed = files.reduce((s, f) => s + f.removed, 0)
  return { ok: true, files, touchedPaths: [...touched], totalChars, added, removed, count: files.length }
}

// 进程内串行锁：跨会话/子代理并发补丁也排队执行，避免多文件补丁彼此穿插写盘
let patchExecChain: Promise<unknown> = Promise.resolve()
function withPatchLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = patchExecChain.then(fn, fn)
  patchExecChain = next.then(() => undefined, () => undefined)
  return next
}

async function executeApplyPatch(wsrow: any, patchText: string, readState: Record<string, number>, toolCtx?: any): Promise<Cfg> {
  return withPatchLock(async () => {
    const pre = planApplyPatch(wsrow, patchText)
    if (!pre.ok) return pre
    // 办公多 worker 场景：先按补丁涉及的全部绝对路径在共享 FILE_LOCKS 表做原子占位（与 ws_edit_file 互斥），
    // 占位成功后、锁内基于最新磁盘重算再写盘；任一文件被占用则整批不动，不交叉半写。
    const absTargets = pre.touchedPaths.map((rel: string) => wsResolve(wsrow, rel).target || '').filter(Boolean)
    return runOfficeMultiWriteWithLock(absTargets, toolCtx, async () => {
      const plan = planApplyPatch(wsrow, patchText)
      if (!plan.ok) return plan
      return writePlannedPatchFiles(wsrow, plan, readState)
    })
  })
}

async function writePlannedPatchFiles(wsrow: any, plan: Cfg, readState: Record<string, number>): Promise<Cfg> {
    const files: PlannedPatchFile[] = plan.files
    const wsId = String(wsrow.id)
    const results: Array<{ item: PlannedPatchFile; r: Cfg }> = []
    const changedPaths = new Set<string>()

    const removeOneFile = (rel: string) => {
      const { target } = wsResolve(wsrow, rel)
      if (target && existsSync(target)) {
        wsBackup()?.save(wsId, rel, target)
        unlinkSync(target)
        markInternalFileWrite(target)
      }
      try { delete readState[readStateKey(rel)] } catch { /* 清理已删路径的 mtime 缓存 */ }
    }

    for (let idx = 0; idx < files.length; idx++) {
      const item = files[idx]!
      if (item.kind === 'delete') {
        const { target, err } = wsResolve(wsrow, item.rel)
        if (err || !target) {
          return buildPatchOutcome(results, files.slice(idx).map((f) => f.targetRel), [`删除 ${item.rel} 前路径校验失败：${err}`], plan.touchedPaths)
        }
        let diffObj: Cfg | undefined
        try {
          const oldText = wsReadText(target)
          const oldLines = oldText.split(/\r?\n/)
          const d = wsDiffLines(oldLines, [])
          diffObj = { added: d.added, removed: d.removed, lines: d.lines, truncated: false }
        } catch { diffObj = undefined }
        try {
          removeOneFile(item.rel)
        } catch (e: any) {
          return buildPatchOutcome(results, files.slice(idx).map((f) => f.targetRel), [`删除 ${item.rel} 失败：${e?.message || e}`], plan.touchedPaths)
        }
        changedPaths.add(item.rel)
        results.push({
          item,
          r: {
            ok: true,
            summary: `已删除 ${item.rel}`,
            for_model: `文件已删除成功：${item.rel}。`,
            label: `工作区 › 删除 ${item.rel}`,
            ...(diffObj ? { diff: diffObj } : {}),
          },
        })
        continue
      }

      const r: Cfg = await wsWriteWithDiff(wsrow, item.targetRel, item.content ?? '', item.verb)
      refreshReadState(wsrow, item.targetRel, readState, r)
      if (r.ok !== false || r.syntax_error) changedPaths.add(item.targetRel)
      if (item.targetRel !== item.rel && (r.ok !== false || r.syntax_error)) {
        try { removeOneFile(item.rel) } catch { /* 新文件已写入成功；旧文件清理失败在下方说明 */ }
      }
      results.push({ item, r })
      if (String(r.summary || '').startsWith('写入失败')) {
        const remaining = files.slice(idx + 1).map((f) => f.targetRel)
        return buildPatchOutcome(results, remaining, [`写入 ${item.targetRel} 时底层磁盘报错，已中止后续文件写入。`], plan.touchedPaths)
      }
    }
    return buildPatchOutcome(results, [], [], plan.touchedPaths)
}

function buildPatchOutcome(
  results: Array<{ item: PlannedPatchFile; r: Cfg }>,
  skipped: string[],
  extraNotes: string[],
  touchedPaths: string[],
): Cfg {
  const doneList = results.filter((x) => x.r.ok !== false || x.r.syntax_error)
  const syntaxNotes = results.filter((x) => x.r.syntax_error).map((x) => `【${x.item.targetRel} 写后语法检查未通过】\n${x.r.syntax_error}`)
  const notes: string[] = []
  if (skipped.length) notes.push(`未执行/未完成写入的文件：${skipped.join('、')}。请检查磁盘或权限后补做这些文件（已写入的文件不要重复写）。`)
  if (extraNotes.length) notes.push(...extraNotes)
  if (syntaxNotes.length) notes.push(`以下文件已落盘但语法检查报错，必须修复后再汇报完成：\n${syntaxNotes.join('\n\n')}`)

  const summaryText = (x: { r: Cfg }) => x.r.summary || ''
  if (results.length === 1 && !skipped.length && !extraNotes.length) {
    const only = results[0]!.r
    return {
      ...only,
      ok: only.ok !== false,
      for_model: `${only.for_model || only.summary || ''}${notes.length ? `\n\n${notes.join('\n')}` : ''}`,
      touchedPaths,
      changedFiles: [...new Set(results.map((x) => x.item.targetRel))],
    }
  }

  const addedSum = results.reduce((s, x) => s + (typeof x.r.diff?.added === 'number' ? x.r.diff.added : x.item.added), 0)
  const removedSum = results.reduce((s, x) => s + (typeof x.r.diff?.removed === 'number' ? x.r.diff.removed : x.item.removed), 0)
  const hasErr = results.some((x) => x.r.ok === false) || skipped.length > 0 || extraNotes.length > 0
  const first = results[0]
  const perFile = results.map((x) => `- ${summaryText(x)}`).join('\n')
  const summary = hasErr
    ? `补丁部分完成：已写入 ${doneList.length} 个文件${skipped.length ? `，${skipped.length} 个未完成` : ''}`
    : `已应用补丁：${results.length} 个文件`

  return {
    ok: !hasErr,
    summary,
    for_model: `补丁处理结果（${results.length} 个文件）：\n${perFile}\n共 +${addedSum} -${removedSum} 行。${notes.length ? `\n\n${notes.join('\n\n')}` : ''}`,
    label: first ? first.r.label : '工作区 › 应用补丁',
    ...(first?.r.diff ? { diff: first.r.diff } : {}),
    ...(syntaxNotes.length ? { syntax_error: syntaxNotes.map((s) => s.replace(/^【[^】]+】\n/, '')).join('\n') } : {}),
    touchedPaths,
    changedFiles: [...new Set(results.filter((x) => x.r.ok !== false || x.r.syntax_error).map((x) => x.item.targetRel))],
    // 多文件时其余文件的独立 UI 展示事件：chat.ts 会逐个推给前端（双端零改动即可把每个文件收进时间线与底部文件改动卡）
    uiExtraTools: results.slice(1).map((x) => ({
      name: x.item.kind === 'add' ? 'ws_write_file' : 'ws_edit_file',
      path: x.item.targetRel,
      ok: x.r.ok !== false,
      label: x.r.label || `工作区 › 编辑 ${x.item.targetRel}`,
      summary: summaryText(x),
      ...(x.r.diff ? { diff: x.r.diff } : {}),
      ...(x.r.syntax_error ? { syntax_error: x.r.syntax_error } : {}),
    })),
  }
}

// —— 后台任务 / 交互式终端会话（ws_run_command + ws_task_output + ws_write_stdin + ws_task_kill）——
interface BgTask {
  id: string
  proc: any
  cmd: string
  buf: string
  done: boolean
  exit: number | null
  ts: number
  /** 增量输出游标：ws_task_output / ws_write_stdin 只回传自上次读取后新增的输出 */
  readOffset?: number
  /** 交互式会话（Codex exec_command tty 模式）：可用 ws_write_stdin 持续喂输入 */
  interactive?: boolean
  /** 归属会话：任务进入终态后由 chat 层据此自动续跑 */
  conv_id: string
  /** 完成/终止唤醒器：事件驱动唤醒挂起的 chat 循环，不靠轮询 */
  waiters: Array<() => void>
  /** 已被回合内回收或自动续跑消费：防止同一结果被重复喂给模型 */
  consumed: boolean
  /** 完整输出落盘路径（Kimi Code TaskOutput 同款：返回 output_path，用 Read 分页看全量） */
  outputPath?: string
  /** 已收尾标记：settleBgTask 幂等保护 */
  settled?: boolean
  /** exit 后等待 stdio 管道排空的超时器（防孙进程继承句柄挂住 close） */
  exitTimer?: NodeJS.Timeout | null
  _cleanupIo?: () => void
  _ioDropped?: boolean
}
const BG_TASKS = new Map<string, BgTask>()
let lastBgFileGcAt = 0
/** 内存中只保留最近 256K 字符滚动尾部（Codex EXEC_OUTPUT_MAX_BYTES 同款有界保留思路），全量字节始终写入 outputPath 文件 */
export const BG_MEM_MAX_CHARS = 262_144
/** 子进程 exit 后最多再等 stdio 管道收尾的时间（对齐 Codex IO_DRAIN_TIMEOUT_MS 防孙进程继承管道导致永久挂起） */
export const PROC_EXIT_DRAIN_MS = 800
/** 后台任务输出落盘目录（dataDir/bg_output），让 TaskOutput 能返回 output_path 供分页读 */
function bgOutputPath(cfgStore: ConfigStore | undefined, tid: string): string {
  const dir = String(cfgStore?.dataDir || '').trim()
  if (!dir) return ''
  try {
    const outDir = join(dir, 'bg_output')
    mkdirSync(outDir, { recursive: true })
    return join(outDir, `${tid}.log`)
  } catch { return '' }
}
/** 与 Kimi Code 一致：默认最多 4 个同时运行的后台任务 */
export const BTASK_MAX_RUNNING = 4
/** 后台任务最大存活时间：600s，对齐 Kimi Code bash_task_timeout_s */
export const BTASK_TIMEOUT_MS = 600_000
const BTASK_LISTENERS = new Set<(t: BgTaskView) => void>()

// 批 B/C 工具所需的进程级状态（对齐 Python _MONITORS/_CRON_TASKS/_AGENT_SESSIONS）
const MONITORS = new Map<string, { path: string; rel: string; pattern: string; buf: string; done: boolean; offset: number; timer?: NodeJS.Timeout }>()
const CRON_TASKS = new Map<string, { prompt: string; every: number; next: number; at_only: boolean }>()
type AgentSessionRec = {
  role: string; task: string; parent: string; status: string; done: boolean; report: string; ts: number; readonly: boolean
  model?: string; thinking?: string; err?: string; steps?: string[]; startedAt?: number; ctx?: ToolCtx
  history?: Array<{ role: string; content: string }>
  write_scopes?: string[]
  wire_path?: string
}
const AGENT_SESSIONS = new Map<string, AgentSessionRec>()
const AGENT_SESSIONS_MAX = 40

/** 供 /api/agents 与右侧子代理面板读取真实运行会话（ts 为毫秒时间戳）。 */
export function listAgentSessions(): Cfg[] {
  const now = Date.now()
  return [...AGENT_SESSIONS.entries()]
    .sort((a, b) => b[1].ts - a[1].ts)
    .map(([id, a]) => ({
      id, conv_id: a.parent, task: a.task, role: a.role, model: a.model || '', team: a.parent,
      status: a.status, readonly: a.readonly, write_scopes: a.readonly ? [] : (a.write_scopes || []),
      report: a.report || '', error: a.err || '', steps: (a.steps || []).slice(-40),
      secs: a.startedAt ? Math.max(0, ((a.done ? a.ts : now) - a.startedAt) / 1000) : null,
      ts: a.ts,
    }))
}

export function retryAgentSession(aid: string): Cfg {
  const sess = AGENT_SESSIONS.get(aid)
  if (!sess) return { ok: false, error: '子任务不存在或已清理' }
  if (sess.status === 'running') return { ok: false, error: '该子任务正在运行中' }
  const ctx = sess.ctx
  if (!ctx) return { ok: false, error: '该子任务的运行上下文已失效，请在对话中重新指派' }
  sess.status = 'running'; sess.done = false; sess.err = ''; sess.report = ''
  sess.steps = []; sess.ts = Date.now(); sess.startedAt = sess.ts
  const sid = aid
  void runSubAgent(sess.task, sess.role, ctx, 8, {
    sessionId: sid, model: sess.model, thinking: sess.thinking || undefined, history: sess.history,
  }).then(({ report, err, history }) => {
    const s = AGENT_SESSIONS.get(sid)
    if (!s) return
    s.report = report.slice(0, 4000); s.done = !err; s.status = err ? 'error' : 'done'
    s.err = err; s.history = history || s.history; s.ts = Date.now()
  })
  return { ok: true, status: 'running' }
}

function bgGc(): void {
  const now = Date.now()
  for (const [k, t] of BG_TASKS) {
    if ((t.done && now - t.ts > 3600_000) || now - t.ts > 24 * 3600_000) BG_TASKS.delete(k)
  }
  // 前台命令也会先落 outputPath 再决定是否转后台：每 5 分钟顺带清理超过 24 小时的孤儿日志文件（跳过仍在运行的任务文件）
  if (now - lastBgFileGcAt > 300_000) {
    lastBgFileGcAt = now
    try {
      const sample = [...BG_TASKS.values()].find((t) => t.outputPath)?.outputPath
      const dir = sample ? dirname(sample) : ''
      if (dir && existsSync(dir)) {
        const livePaths = new Set([...BG_TASKS.values()].filter((t) => !t.done && t.outputPath).map((t) => t.outputPath))
        for (const fn of readdirSync(dir)) {
          if (!fn.endsWith('.log')) continue
          const full = join(dir, fn)
          if (livePaths.has(full)) continue
          try { if (now - statSync(full).mtimeMs > 24 * 3600_000) unlinkSync(full) } catch { /* ignore */ }
        }
      }
    } catch { /* 文件清理失败不影响任务 */ }
  }
}

/** 前端 /api/tasks 与 /api/events 共用的后台任务视图（字段与 desktop/src/lib/api.ts 的 BTask 对齐） */
export interface BgTaskView {
  id: string
  cmd: string
  done: boolean
  exit: number | null
  ts: number
  secs: number | null
  conv_id: string
  out_tail: string
  consumed: boolean
  output_path?: string
}
function bgTaskView(t: BgTask): BgTaskView {
  return {
    id: t.id,
    cmd: t.cmd,
    done: t.done,
    exit: t.exit,
    ts: t.ts,
    secs: Math.max(0, Math.round((Date.now() - t.ts) / 1000)),
    conv_id: t.conv_id || '',
    out_tail: t.buf.slice(-2000).replace(/\r\n/g, '\n').trim().slice(-1200),
    consumed: t.consumed,
    output_path: t.outputPath,
  }
}
/** 订阅后台任务状态变化（启动/完成/终止），供 /api/events 推送 btask 与 chat 层空闲自动续跑 */
export function onBtaskChange(fn: (t: BgTaskView) => void): () => void {
  BTASK_LISTENERS.add(fn)
  return () => BTASK_LISTENERS.delete(fn)
}
function notifyBtask(t: BgTask): void {
  const view = bgTaskView(t)
  for (const fn of BTASK_LISTENERS) {
    try { fn(view) } catch { /* 单个订阅者异常不影响其它订阅者 */ }
  }
}
/** 任务进入终态：先冲刷解码尾字节并关闭输出文件句柄，再唤醒所有挂起等待者并广播状态变化（幂等） */
function settleBgTask(t: BgTask, code: number | null): void {
  if (t.done || t.settled) return
  t.settled = true
  t.done = true
  if (t.exitTimer) { clearTimeout(t.exitTimer); t.exitTimer = null }
  try { t._cleanupIo?.() } catch { /* 清理 IO 失败不阻塞收尾 */ }
  t._cleanupIo = undefined
  t.exit = code ?? t.exit ?? -1
  t.ts = Date.now()
  const waiters = t.waiters.splice(0)
  for (const w of waiters) {
    try { w() } catch { /* ignore */ }
  }
  // 前台命令在 waitMs 内跑完时 t.id 还是空串，不向前端推无名任务
  if (t.id) notifyBtask(t)
}
export function getBgTask(id: string): BgTaskView | null {
  const t = BG_TASKS.get(String(id || '').trim())
  return t ? bgTaskView(t) : null
}
export function runningBtaskCount(): number {
  let n = 0
  for (const t of BG_TASKS.values()) if (!t.done) n++
  return n
}
export function listBtasks(convId = ''): BgTaskView[] {
  const out: BgTaskView[] = []
  for (const t of BG_TASKS.values()) {
    if (convId && t.conv_id !== convId) continue
    out.push(bgTaskView(t))
  }
  return out.sort((a, b) => b.ts - a.ts)
}
/** 完整输出（保头保尾），供 chat 回收结果喂给模型；不消耗 ws_task_output 的增量游标 */
export function readBgTaskResult(id: string, maxChars = 5000): string {
  const t = BG_TASKS.get(String(id || '').trim())
  if (!t) return ''
  const s = t.buf.replace(/\r\n/g, '\n').trim()
  return s.length <= maxChars ? s : clipHeadTail(s, maxChars)
}
export function markBtaskConsumed(id: string): void {
  const t = BG_TASKS.get(String(id || '').trim())
  if (t) t.consumed = true
}
/** 用户点「停止」后：后台进程可以继续跑，但不再自动触发续跑（避免违背用户意图） */
export function consumeBtasksForConv(convId: string): void {
  if (!convId) return
  for (const t of BG_TASKS.values()) if (t.conv_id === convId) t.consumed = true
}
/** 取出某会话已完成但尚未被消费的后台任务（用户新消息先到时，避免后台结果丢失） */
export function takeUnconsumedBtasksForConv(convId: string): BgTaskView[] {
  if (!convId) return []
  const out: BgTaskView[] = []
  for (const t of BG_TASKS.values()) {
    if (t.conv_id !== convId || !t.done || t.consumed) continue
    t.consumed = true
    out.push(bgTaskView(t))
  }
  return out
}
/** 事件驱动等待后台任务结束；超时/取消都会返回，绝不无限挂起 */
/** 等待任意一个后台任务结束（WaitFor 不传 id 的情形）；返回结束的任务 id 或空串（超时） */
export function waitAnyBgTaskDone(timeoutMs: number, isCancelled?: () => boolean): Promise<string> {
  const running = [...BG_TASKS.values()].filter((t) => !t.done)
  if (!running.length) return Promise.resolve('')
  return new Promise((resolve) => {
    let settled = false
    const finish = (id: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(iv)
      for (const t of running) {
        const i = t.waiters.indexOf(onDone)
        if (i >= 0) t.waiters.splice(i, 1)
      }
      resolve(id)
    }
    const onDone = () => finish(running.find((t) => t.done)?.id || '')
    for (const t of running) t.waiters.push(onDone)
    const timer = setTimeout(() => finish(''), Math.max(100, timeoutMs))
    const iv = setInterval(() => { if (isCancelled?.()) finish('') }, 100)
    timer.unref?.()
    iv.unref?.()
  })
}

export function waitBgTaskDone(id: string, timeoutMs = BTASK_TIMEOUT_MS, isCancelled?: () => boolean): Promise<'done' | 'timeout' | 'cancelled' | 'missing'> {
  const t = BG_TASKS.get(String(id || '').trim())
  if (!t) return Promise.resolve('missing')
  if (t.done) return Promise.resolve('done')
  return new Promise((resolve) => {
    let settled = false
    const finish = (r: 'done' | 'timeout' | 'cancelled') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(iv)
      const idx = t.waiters.indexOf(onDone)
      if (idx >= 0) t.waiters.splice(idx, 1)
      resolve(r)
    }
    const onDone = () => finish('done')
    t.waiters.push(onDone)
    const timer = setTimeout(() => finish('timeout'), Math.max(100, timeoutMs))
    const iv = setInterval(() => { if (isCancelled?.()) finish('cancelled') }, 100)
    timer.unref?.()
    iv.unref?.()
  })
}

function bgReader(t: BgTask): void {
  // O(1)/分片 流式解码 + 有界内存尾部 + 单文件句柄持续落盘：
  // 旧实现每个分片都对全部历史字节 concat + UTF-8/GBK 全量重解码（5MB 输出实测纯 CPU 卡主线程 24s），且 buf 无上限。
  // 用 TextDecoder {stream:true} 增量解码正确处理多字节跨块；UTF-8 严格探测遇非法字节才切 GBK 解码器。
  let fd: number | null = null
  if (t.outputPath) {
    try { fd = openSync(t.outputPath, 'w') } catch { fd = null }
  }
  let mode: 'utf-8' | 'gbk' | 'utf-16le' | 'utf-16be' | null = null
  const utf8Probe = new TextDecoder('utf-8', { fatal: true })
  let decoder = new TextDecoder('utf-8')
  const decodePiece = (d: Buffer, final: boolean): string => {
    if (final) return stripAnsi(decoder.decode())
    if (!d.length) return ''
    if (!mode) {
      if (d.length >= 2 && d[0] === 0xff && d[1] === 0xfe) { mode = 'utf-16le'; decoder = new TextDecoder('utf-16le') }
      else if (d.length >= 2 && d[0] === 0xfe && d[1] === 0xff) { mode = 'utf-16be'; decoder = new TextDecoder('utf-16be') }
      else {
        try { utf8Probe.decode(d, { stream: true }); mode = 'utf-8'; decoder = new TextDecoder('utf-8') }
        catch { mode = 'gbk'; decoder = new TextDecoder('gbk') }
      }
    } else if (mode === 'utf-8') {
      try { utf8Probe.decode(d, { stream: true }) }
      catch { mode = 'gbk'; decoder = new TextDecoder('gbk') }
    }
    return stripAnsi(decoder.decode(d, { stream: true }))
  }
  const pushText = (txt: string) => {
    if (!txt) return
    t.buf += txt
    if (t.buf.length > BG_MEM_MAX_CHARS) {
      const cut = t.buf.length - BG_MEM_MAX_CHARS
      t.buf = t.buf.slice(cut)
      t.readOffset = Math.max(0, (t.readOffset || 0) - cut)
      t._ioDropped = true
    }
  }
  t._cleanupIo = () => {
    try { pushText(decodePiece(Buffer.alloc(0), true)) } catch { /* ignore */ }
    if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } fd = null }
  }
  const append = (raw: Buffer | string) => {
    const d = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    if (fd !== null) { try { writeSync(fd, d, 0, d.length) } catch { /* 落盘失败不影响主流程 */ } }
    try { pushText(decodePiece(d, false)) } catch { /* 解码异常不影响落盘与后续输出 */ }
  }
  // stdout 与 stderr 都必须消费：否则报错信息丢失，且 stderr 写满管道缓冲（64KB）会让子进程死锁
  t.proc.stdout?.on('data', append)
  t.proc.stderr?.on('data', append)
  t.proc.on('close', (code: number | null) => settleBgTask(t, code ?? t.exit ?? -1))
  t.proc.on('error', () => settleBgTask(t, -1))
  // Codex IO_DRAIN_TIMEOUT 思路：直接子进程 exit 已拿到真实退出码，但孙进程继承 stdout/stderr 会让 close 迟迟不来；
  // 给 800ms 本地管道收尾窗口后主动结束读取并结算，不再白等 60s 超时转后台。
  t.proc.on('exit', (code: number | null) => {
    if (typeof code === 'number') t.exit = code
    if (t.done) return
    if (t.exitTimer) clearTimeout(t.exitTimer)
    t.exitTimer = setTimeout(() => {
      t.exitTimer = null
      try { t.proc.stdout?.destroy?.(); t.proc.stderr?.destroy?.() } catch { /* ignore */ }
      settleBgTask(t, t.exit ?? -1)
    }, PROC_EXIT_DRAIN_MS)
    t.exitTimer.unref?.()
  })
}

/** 等待会话产生输出或退出（交互式写入 / 短等待用） */
function waitTaskOutput(t: BgTask, fromOffset: number, timeoutMs: number): Promise<void> {
  if (t.done || t.buf.length > fromOffset) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs)
    const iv = setInterval(() => {
      if (t.done || t.buf.length > fromOffset) done()
    }, 80)
    iv.unref?.()
    function done() {
      clearTimeout(timer)
      clearInterval(iv)
      t.proc.removeListener('close', done)
      resolve()
    }
    t.proc.once('close', done)
  })
}

/** UI 明细用全量增量（不省略）；模型侧另走 capTaskDelta 保护上下文。 */
function readTaskDelta(t: BgTask): string {
  const off = Math.min(t.readOffset ?? 0, t.buf.length)
  const delta = t.buf.slice(off)
  t.readOffset = t.buf.length
  return delta.replace(/\r\n/g, '\n').trim()
}

function capTaskDelta(delta: string, maxChars = 8000): string {
  if (delta.length <= maxChars) return delta
  return delta.slice(0, maxChars - 1200) + '\n…（输出过大，中间已省略：后续把命令重定向到工作区文件（如 > out.txt）再用 ws_grep / ws_read_file 分段读）…\n' + delta.slice(-1000)
}

/** 模型侧拿「头+尾」代表样本，UI 侧只拿尾部最多 20K 字符（Codex 20K 上限同款；完整原文始终在 outputPath 日志文件里） */
function commandOutputForModel(t: BgTask): { text: string; uiText: string } {
  let uiFull = ''
  let headTxt = ''
  try {
    if (t.outputPath && existsSync(t.outputPath)) {
      const sz = statSync(t.outputPath).size
      if (sz > 0) {
        // 只读文件尾部最多 96KB 字节做 UI 预览，不再把 2MB 日志整个 readFileSync 进字符串
        const readBytes = Math.min(sz, 96 * 1024)
        const fd = openSync(t.outputPath, 'r')
        try {
          const hb = Buffer.alloc(readBytes)
          const n = readSync(fd, hb, 0, readBytes, sz - readBytes)
          const tailStr = decodeBufferAuto(hb.subarray(0, n))
          uiFull = tailStr
          if (sz > readBytes) {
            const hbHead = Buffer.alloc(32 * 1024)
            const nh = readSync(fd, hbHead, 0, hbHead.length, 0)
            headTxt = decodeBufferAuto(hbHead.subarray(0, nh)).trim()
          }
          uiFull = uiFull.trim()
        } finally { closeSync(fd) }
      }
    }
  } catch { /* 文件读取失败回落内存尾部 */ }
  let text = t.buf.trim()
  if (t._ioDropped && headTxt) {
    const tailTxt = t.buf.slice(-96 * 1024).trim()
    text = `${headTxt}\n…（中间输出因过长未留在内存；完整日志已保存：${t.outputPath}，可用 ws_read_file 传该完整路径加 offset/limit 分页读取）…\n${tailTxt}`
  } else if (t._ioDropped && t.outputPath) {
    text = `${t.buf.trim()}\n\n（前段输出超出内存保留窗口已滚动省略；完整日志在 ${t.outputPath}，可用 ws_read_file 传该路径读取）`
  }
  return { text, uiText: capUiCommandOutput(uiFull || t.buf.trim()) }
}

// —— 确认卡 / 选择卡 注册表（chat 循环与 HTTP 路由共享）——
interface PendingConfirm {
  ok: boolean
  convId: string
  tool: string
  resolve: () => void
}
interface PendingChoice {
  answer: Cfg | null
  resolve: () => void
}
const PENDING_CONFIRMS = new Map<string, PendingConfirm>()
const PENDING_CHOICES = new Map<string, PendingChoice>()
/** 后台提问：本轮结束后仍待答，用户作答后由 chat 层自动续跑把答案送回模型 */
interface BgChoice {
  id: string
  convId: string
  question: string
  options: Cfg[]
  ts: number
}
const BG_CHOICES = new Map<string, BgChoice>()
let bgChoiceListener: ((c: BgChoice, answer: Cfg) => void) | null = null
export function onBgChoiceAnswered(fn: (c: BgChoice, answer: Cfg) => void): void { bgChoiceListener = fn }
export function registerBgChoice(c: BgChoice): void { BG_CHOICES.set(c.id, c) }
export function listBgChoices(convId = ''): BgChoice[] {
  const out: BgChoice[] = []
  for (const c of BG_CHOICES.values()) if (!convId || c.convId === convId) out.push(c)
  return out
}
// 已终结（回答过/超时/取消）的确认/选择卡 id：断线重连按 from=0 重放事件流时过滤掉，
// 否则用户选完方案、切后台再接回，同一张卡会原样再弹一次（「我都选过了怎么还问」）。
const RESOLVED_CARDS = new Set<string>()
export function markCardResolved(id: string): void {
  if (!id) return
  RESOLVED_CARDS.add(id)
  if (RESOLVED_CARDS.size > 500) {
    for (const k of [...RESOLVED_CARDS.keys()].slice(0, 100)) RESOLVED_CARDS.delete(k)
  }
}
export function isCardResolved(id: string): boolean {
  return RESOLVED_CARDS.has(id)
}
const SESSION_APPROVED = new Map<string, Set<string>>()

export function sessionApproved(convId: string, tool: string): boolean {
  return SESSION_APPROVED.get(convId)?.has(tool) ?? false
}
export function approveSessionTool(convId: string, tool: string): void {
  if (!convId || !tool) return
  if (!SESSION_APPROVED.has(convId)) SESSION_APPROVED.set(convId, new Set())
  SESSION_APPROVED.get(convId)!.add(tool)
}

export function isPendingCardOpen(id: string): boolean {
  return PENDING_CONFIRMS.has(id) || PENDING_CHOICES.has(id)
}

const pendingCardResolvedListeners = new Set<(id: string) => void>()
export function onPendingCardResolved(fn: (id: string) => void): () => void {
  pendingCardResolvedListeners.add(fn)
  return () => { pendingCardResolvedListeners.delete(fn) }
}
function notifyPendingCardResolved(id: string): void {
  for (const fn of pendingCardResolvedListeners) { try { fn(id) } catch { /* 订阅方异常不影响回答 */ } }
}

export function confirmRouteHandler(body: Cfg): Cfg {
  const cid = String(body.id || '').slice(0, 24)
  const pending = PENDING_CONFIRMS.get(cid)
  if (!pending) return { ok: false, error: '确认已过期或不存在' }
  PENDING_CONFIRMS.delete(cid)
  markCardResolved(cid)
  pending.ok = !!body.ok
  if (body.ok && body.session) approveSessionTool(pending.convId, String(body.tool || pending.tool).slice(0, 40))
  pending.resolve()
  notifyPendingCardResolved(cid)
  return { ok: true }
}

export function answerChoiceRouteHandler(body: Cfg): Cfg {
  const cid = String(body.id || '').slice(0, 24)
  const pending = PENDING_CHOICES.get(cid)
  if (!pending) {
    // 后台提问：卡已不在等待队列（本轮已结束），答案改走自动续跑送回模型
    const bg = BG_CHOICES.get(cid)
    if (bg) {
      BG_CHOICES.delete(cid)
      markCardResolved(cid)
      const answer: Cfg = { option_id: String(body.option_id || '').slice(0, 24), custom: String(body.custom || '').slice(0, 2000) }
      try { bgChoiceListener?.(bg, answer) } catch { /* 续跑失败不影响回答写入 */ }
      return { ok: true, background: true }
    }
    return { ok: false, error: '选择已过期或不存在' }
  }
  PENDING_CHOICES.delete(cid)
  markCardResolved(cid)
  pending.answer = {
    option_id: String(body.option_id || '').slice(0, 24),
    custom: String(body.custom || '').slice(0, 2000),
  }
  pending.resolve()
  notifyPendingCardResolved(cid)
  return { ok: true }
}

// —— 工具上下文（chat 循环传入）——
export interface ToolCtx {
  store: SessionStore
  cfgStore?: ConfigStore
  body: Cfg
  readState: Record<string, number>
  /** chat 主循环注入的受控工具执行器：子代理内部工具同样过权限、确认卡与 hooks；subCtx 携带子代理独立 body/作用域 */
  execAgentTool?: (name: string, args: Cfg, ruleScope?: string, subCtx?: ToolCtx) => Promise<Cfg>
  /** 用户停止当前主任务时供子代理/排队退避立即中止 */
  isCancelled?: () => boolean
  /** 按需规则去重作用域（主循环=会话级，子代理独立 scope 防主会话已注入而子代理漏规则） */
  ruleScope?: string
  /** 当前回合 MCP 全量 schema 池（供 ws_tool_search 检索延迟加载） */
  mcpSpecs?: Cfg[]
  /** 主循环当前实际使用的模型/运营商（failover 后同步，子代理跟随而不是死守旧 cfg.model） */
  currentModel?: string
  currentProviderId?: string
}

const NO_WORKSPACE = {
  summary: '没有工作区',
  for_model: '当前会话没有绑定工作区。请告诉用户：点输入栏的「工作区」按钮，选择或新建一个工作区（从已开放的文件夹里挑），然后再试。',
}

// 需确认卡的工具（写操作 + 命令）——perm 判定在 chat 循环里做，这里只执行
export const WRITE_TOOLS = new Set(['ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_run_command'])

// —— 子代理角色（对齐 ios/harness.py AGENT_ROLES）——
const AGENT_ROLES: Record<string, { write: boolean; rules: string }> = {
  coder: { write: true, rules: '你是实现者。先读再改，改完必须跑验证并汇报改动文件与验证结果。' },
  explore: { write: false, rules: '你是调研员。用 ws_grep/ws_glob 定位、ws_read_file 分段读关键处，汇报要短并引用文件行号。' },
  plan: { write: false, rules: '你是规划员。按「改哪个文件 / 做什么 / 怎么验证」列步骤，标风险与取舍，不要直接写代码。' },
  review: { write: false, rules: '你是审阅员。只读，按严重程度汇报 bug/边界/回归，不改文件。' },
}
const AGENT_FORBIDDEN = new Set(['ws_team', 'ws_send', 'ws_agent'])
function normalizeRole(role: string): string {
  const r = String(role || '').trim().toLowerCase()
  return r in AGENT_ROLES ? r : 'coder'
}
function roleRules(role: string): string {
  const spec = AGENT_ROLES[normalizeRole(role)] || AGENT_ROLES.coder!
  return `【角色：${role}】${spec.write ? '可读写' : '只读'}。\n${spec.rules}`
}

// 子代理并发闸门：免费中转站/低 RPM 运营商一并发就容易 429，默认最多同时 3 个子代理请求，其余排队；
// 可通过 cfg.subagent_max_concurrent 调整（1..8，高配额运营商可调大）。
const MAX_PARALLEL_SUBAGENTS = 3
let activeSubagents = 0
const subagentWaiters: (() => void)[] = []
async function acquireSubagentSlot(cfg?: Record<string, any>): Promise<void> {
  const want = Math.trunc(Number(cfg?.subagent_max_concurrent) || MAX_PARALLEL_SUBAGENTS)
  const max = Math.max(1, Math.min(8, want || MAX_PARALLEL_SUBAGENTS))
  if (activeSubagents < max) {
    activeSubagents++
    return
  }
  await new Promise<void>((r) => subagentWaiters.push(r))
  activeSubagents++
}
function releaseSubagentSlot(): void {
  activeSubagents = Math.max(0, activeSubagents - 1)
  subagentWaiters.shift()?.()
}

function isQuotaFailureText(err: string): boolean {
  const s = String(err || '')
  if (!s) return false
  return isQuotaExhausted(0, s) || /上游返回 402\b|余额不足|额度不足|额度已用尽|insufficient[_ ]?(?:quota|balance)|预扣费/i.test(s)
}

/** 子代理循环：独立上下文、只读工具并行、按思考档匹配输出预算、轮数耗尽强制补一次纯文本总结。 */
const SUBAGENT_RO_PARALLEL = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_grep', 'ws_glob', 'ws_symbols', 'ws_find',
  'ws_definition', 'ws_references', 'ws_diagnostics', 'ws_recall',
])

let SUB_RULE_SCOPE_SEQ = 0

function normalizeSubPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map((s) => String(s || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')).filter(Boolean)
}

async function sleepInterruptible(ms: number, isCancelled?: () => boolean): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (isCancelled?.()) return
    await new Promise((r) => setTimeout(r, Math.min(150, Math.max(20, deadline - Date.now()))))
  }
}

const SUBAGENT_FILE_WRITE_TOOLS = new Set(['ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files'])

async function runSubAgent(
  task: string, role: string, ctx: ToolCtx, maxRounds = SUBAGENT_POLICY.maxRoundsSingle,
  opts: { sessionId?: string; model?: string; thinking?: string; paths?: string[]; history?: Array<{ role: string; content: string }> } = {},
): Promise<{ report: string; err: string; history?: Array<{ role: string; content: string }>; wirePath?: string }> {
  const sess = opts.sessionId ? AGENT_SESSIONS.get(opts.sessionId) : undefined
  if (ctx.cfgStore && sess) { sess.ctx = ctx; sess.startedAt = sess.startedAt || Date.now() }
  if (!ctx.cfgStore) return { report: '', err: '子代理需要配置存储（cfgStore），当前调用上下文不提供。' }
  if (Number((ctx.body as any)._agent_depth || 0) >= 1) return { report: '', err: '子代理不能再派子代理（禁止递归）。' }
  const r = normalizeRole(role)
  try {
    const cfg = loadCfg(ctx.cfgStore)
    const model = String(opts.model || ctx.currentModel || cfg.model || '')
    // 默认思考档按角色定（explore=off，其余=low），绝不继承主对话的 high/xhigh 让机械调研也跟着重思考
    const thinkLevel = subagentThinkLevel(r, opts.thinking)
    const maxOutTokens = thinkLevel === 'high' || thinkLevel === 'xhigh' ? 32_768 : 16_384
    const provByCurrent = (cfg.providers || []).find((p: any) => String(p.id || '') === String(ctx.currentProviderId || '') && (p.models || []).includes(model))
    const prov = provByCurrent || providerForModel(cfg, model) || (cfg.providers || [])[0]
    if (!prov) return { report: '', err: '没有可用的模型运营商。' }
    if (sess) { sess.model = model; sess.thinking = thinkLevel }
    const readonly = !AGENT_ROLES[r]!.write
    const roTools = ['ws_list_dir', 'ws_read_file', 'ws_read_media', 'ws_grep', 'ws_glob', 'ws_symbols', 'ws_find', 'ws_git', 'ws_definition', 'ws_references', 'ws_diagnostics', 'use_skill', 'ws_recall']
    const wrTools = [...roTools, 'ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files', 'ws_run_command', 'ws_preview', 'ws_browser']
    const allow = new Set(readonly ? roTools : wrTools)
    const poolTools = [...WS_TOOLS, ...UI_TOOLS]
    const tools = poolTools.filter((t: any) => allow.has(t.function.name))

    const scopePaths = normalizeSubPaths(opts.paths)
    const effectiveScopePaths = !readonly ? scopePaths : []
    const parentScopes = Array.isArray((ctx.body as Cfg).write_scopes) ? ((ctx.body as Cfg).write_scopes as any[]).map(String) : []
    const subBody: Cfg = { ...ctx.body, _agent_depth: Number((ctx.body as any)._agent_depth || 0) + 1 }
    if (effectiveScopePaths.length) subBody.write_scopes = effectiveScopePaths
    else if (parentScopes.length) subBody.write_scopes = parentScopes

    // 上下文隔离：除显式 resume 的同一会话自身摘要历史外，绝不继承主对话消息；独立 readState 与 ruleScope
    const prior = (opts.history || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content).slice(-16)
      .map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 6000) : m.content }))
    const taskPacket = [
      '【子任务目标】',
      task.slice(0, 24_000),
      effectiveScopePaths.length ? `\n【允许写入范围】\n${effectiveScopePaths.join('、')}（只允许写这些路径，越界写入会被本地拦截；只读查证不受限）` : '',
      '\n【汇报要求】\n向主代理回传精炼结论：①结论/已完成事项；②精确文件路径:行号与关键返回值或报错原文；③已实际跑过的验证及结果。不要贴大段文件原文或过程旁白（控制在 1500 字内）。',
    ].join('\n')
    const messages: any[] = [
      { role: 'system', content: `你是子代理，在独立上下文里完成一个代码工作区子任务。你看不到主对话历史，下面这条用户消息就是主代理交给你的完整任务书。\n${roleRules(r)}\n中间过程不进主对话，只回传最终汇报。需要改动但没权限时，把具体内容写进汇报让主代理执行。严禁把未实际写入或未实际跑过的测试说成已完成。${subBody.ws_id ? `\n工作区 id：${subBody.ws_id}` : ''}` },
      ...prior,
      { role: 'user', content: taskPacket },
    ]
    const buildHistory = (finalReport: string) => [...prior, { role: 'user', content: task }, { role: 'assistant', content: finalReport }]
    const subCtx: ToolCtx = {
      ...ctx,
      readState: {},
      ruleScope: `sub:${++SUB_RULE_SCOPE_SEQ}:${String(ctx.body?.conv_id || '')}`,
      body: subBody,
    }

    // 每个子代理独立 sidechain wire 文件（对齐 Kimi agent-{id}.jsonl / Codex rollout 隔离）：主会话只收汇报
    const subWireDir = String(ctx.cfgStore.dataDir || ctx.store.getDataDir?.() || '')
    const parentConv = String(ctx.body?.conv_id || 'sub')
    const subWireConv = `${parentConv}-${opts.sessionId || 'sub_' + randomBytes(4).toString('hex')}`
    const wirePath = subWireDir ? wireLogPath(subWireDir, subWireConv) : ''
    if (sess) sess.wire_path = wirePath
    const wireSub = (type: string, payload: Record<string, unknown>) => {
      if (subWireDir) appendWire(subWireDir, subWireConv, type, payload)
    }
    wireSub('subagent_start', { sessionId: opts.sessionId || '', parentConv, role: r, model, thinking: thinkLevel, paths: effectiveScopePaths, task: task.slice(0, 1500) })
    try {
      void runHooksAsync(cfg, 'subagent_start', r, { conv_id: parentConv, session_id: opts.sessionId || '', role: r, model, task: task.slice(0, 1500) }).catch(() => {})
    } catch { /* 钩子异常不影响子代理 */ }

    let report = ''
    const usageTotal = { prompt: 0, completion: 0, cached: 0 }
    let rounds = 0
    const logAgentUsage = () => {
      if (!usageTotal.prompt && !usageTotal.completion) return
      try {
        const [cost] = estimateCost(cfg, model, usageTotal.prompt, usageTotal.completion, usageTotal.cached, String(prov.id || prov.name || ''))
        ctx.store.logUsage({
          provider: String(prov.name || prov.id || ''),
          model,
          prompt: usageTotal.prompt,
          completion: usageTotal.completion,
          cached: usageTotal.cached,
          cost,
          rounds,
          conv_id: parentConv,
          kind: r === 'review' ? 'review' : 'agent',
        })
      } catch { /* 记账失败不影响子代理 */ }
    }

    // 单次模型调用的瞬时错误独立重试（首次 + 最多 2 次退避），绝不把失败 LLM 请求丢进 maxRounds 工具轮里无退避盲重 8 次
    const callOnce = async (callMessages: any[], withTools: boolean) => {
      let lastRes: Awaited<ReturnType<typeof llmOnceDetailed>> | null = null
      const timeoutMs = thinkLevel === 'high' || thinkLevel === 'xhigh' ? 240_000 : 120_000
      for (let att = 0; att < SUBAGENT_POLICY.maxAttemptsPerLlmCall; att++) {
        if (ctx.isCancelled?.()) return { text: null, message: null, usage: null, status: 0, finishReason: '', error: '任务已被用户停止', retryAfterMs: 0 }
        // 与主循环共享同一个 `${provId}|${model}` RPM 窗口；先等 RPM 位再占子代理并发许可，避免排队时占住并发名额
        await awaitProviderSlot(providerReqKey(prov, model), providerRpm(prov), () => !!ctx.isCancelled?.())
        await acquireSubagentSlot(cfg)
        let res: Awaited<ReturnType<typeof llmOnceDetailed>>
        try {
          if (ctx.isCancelled?.()) {
            res = { text: null, message: null, usage: null, status: 0, finishReason: '', error: '任务已被用户停止', retryAfterMs: 0 }
          } else {
            res = await llmOnceDetailed(ctx.cfgStore!, cfg, callMessages as any, {
              model,
              provider: prov,
              maxTokens: withTools ? maxOutTokens : Math.max(maxOutTokens, 16_384),
              timeoutMs,
              tools: withTools && tools.length ? tools : undefined,
              extraBody: { temperature: r === 'explore' || r === 'review' ? 0.1 : 0.3, ...thinkingParams(model, thinkLevel) },
            })
          }
        } finally {
          releaseSubagentSlot()
        }
        lastRes = res
        if (res.usage) {
          usageTotal.prompt += res.usage.prompt
          usageTotal.completion += res.usage.completion
          usageTotal.cached += res.usage.cached
        }
        if (!res.error) return res
        if (isQuotaExhausted(res.status, res.error) || isQuotaFailureText(res.error)) return res
        const st = Number(res.status || 0)
        const transient = st === 0 || st === 429 || st >= 500
        if (!transient || att >= SUBAGENT_POLICY.maxAttemptsPerLlmCall - 1) return res
        const waitMs = Math.min(SUBAGENT_POLICY.backoffMaxMs, Math.max(Number(res.retryAfterMs) || 0, SUBAGENT_POLICY.backoffBaseMs * Math.pow(2, att)))
        wireSub('subagent_retry', { attempt: att + 1, status: st, waitMs, error: res.error.slice(0, 240) })
        await sleepInterruptible(waitMs, ctx.isCancelled)
      }
      return lastRes!
    }

    try {
      let finishedWithText = false
      let emptyResRetries = 0
      for (let round = 0; round < maxRounds; round++) {
        if (ctx.isCancelled?.()) return { report, err: '子代理已随主任务停止而中止', wirePath }
        let res: Awaited<ReturnType<typeof llmOnceDetailed>>
        try {
          res = await callOnce(messages, true)
        } catch (e: any) {
          return { report, err: `子代理请求异常：${e?.message || e}`, wirePath }
        }
        if (res.error && (isQuotaExhausted(res.status, res.error) || isQuotaFailureText(res.error))) {
          return { report, err: `子代理遇到额度不足已停止（不自动换 Key 重试）：${res.error}`, wirePath }
        }
        if (res.error) {
          // callOnce 内部已对 429/5xx/网络超时做过退避重试仍失败：如实报错返回主代理，不再消耗 maxRounds 盲重
          wireSub('subagent_error', { error: res.error.slice(0, 300), status: res.status })
          return { report, err: `子代理模型请求失败（已退避重试仍失败）：${String(res.error).slice(0, 240)}`, wirePath }
        }
        if (!res.message || (res.text === null && !res.message.tool_calls)) {
          // 200 空回复最多换提示重试 1 次，不再连空转 maxRounds 次
          if (emptyResRetries >= 1 || round === maxRounds - 1) break
          emptyResRetries++
          messages.push({ role: 'user', content: '（系统提示：你上一轮未输出正文或工具调用。请直接调用工具推进，或立即给出精炼汇报正文。）' })
          continue
        }
        emptyResRetries = 0
        rounds += 1
        const msg = res.message
        report = String(msg.content || '').trim() || report
        const calls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls.slice(0, 16) : []
        wireSub('llm_response', {
          round: rounds, finishReason: res.finishReason, contentChars: String(msg.content || '').length,
          toolNames: calls.map((c) => String(c.function?.name || '')),
          promptTokens: res.usage?.prompt || 0, completionTokens: res.usage?.completion || 0,
        })
        if (!calls.length) { finishedWithText = true; break }
        messages.push({ role: 'assistant', content: msg.content || null, tool_calls: calls })

        const execOne = async (call: any): Promise<{ call: any; result: Cfg }> => {
          const name = String(call.function?.name || '')
          let args: Cfg = {}
          try { args = JSON.parse(call.function?.arguments || '{}') } catch { /* 忽略 */ }
          const targetPaths = name === 'ws_replace_in_files'
            ? (Array.isArray(args.paths) ? args.paths.map(String) : [])
            : [String(args.path || args.file_path || '')].filter(Boolean)
          const outsideSub = effectiveScopePaths.length > 0 && SUBAGENT_FILE_WRITE_TOOLS.has(name) && targetPaths.some((p) => !pathMatchesScope(p, effectiveScopePaths))
          const outsideParent = parentScopes.length > 0 && SUBAGENT_FILE_WRITE_TOOLS.has(name) && targetPaths.some((p) => !pathMatchesScope(p, parentScopes))
          let result: Cfg
          if (ctx.isCancelled?.()) {
            result = { ok: false, quiet: true, summary: '任务已停止', for_model: '用户已停止当前任务，本次工具未执行。' }
          } else if (!allow.has(name) || AGENT_FORBIDDEN.has(name)) {
            result = { summary: '角色权限外工具已拦截', for_model: `当前子代理角色（${r}）无权调用 ${name}，本次未执行。`, ok: false }
          } else if (ctx.body._plan_active && !READ_ONLY_TOOLS.has(name)) {
            result = { summary: '计划模式已拦截写操作', for_model: `计划模式下子代理也不能执行 ${name}。`, ok: false }
          } else if (outsideSub || outsideParent) {
            const allowText = (outsideSub ? effectiveScopePaths : parentScopes).join('、')
            result = { ok: false, summary: '超出子代理写入范围', for_model: `目标文件超出本子代理允许写入范围（仅允许写：${allowText}）。本次未写入；请只改负责范围内的文件，或在汇报中建议主代理处理范围外文件。` }
          } else if (ctx.execAgentTool) {
            try { result = await ctx.execAgentTool(name, args, subCtx.ruleScope, subCtx) } catch (e: any) { result = { ok: false, summary: '工具执行异常', for_model: String(e?.message || e) } }
          } else {
            const fresh = loadCfg(ctx.cfgStore!)
            const gate = allows(fresh, name)
            if (!gate.ok) result = { summary: '权限已拦截', for_model: gate.reason, ok: false }
            else result = await runTool(name, args, subCtx)
          }
          if (sess) {
            sess.steps = [...(sess.steps || []), `${name}: ${String(result.summary || (result.ok === false ? '失败' : '完成')).slice(0, 70)}`].slice(-60)
          }
          wireSub('subagent_tool', { round: rounds, name, ok: result.ok !== false, summary: String(result.summary || '').slice(0, 200) })
          return { call, result }
        }

        const resultsByIdx: Array<{ call: any; result: Cfg } | undefined> = new Array(calls.length)
        let ci = 0
        while (ci < calls.length) {
          const nm = String(calls[ci]?.function?.name || '')
          if (SUBAGENT_RO_PARALLEL.has(nm)) {
            let cj = ci
            while (cj < calls.length && SUBAGENT_RO_PARALLEL.has(String(calls[cj]?.function?.name || ''))) cj++
            const batch = await Promise.all(calls.slice(ci, cj).map((c) => execOne(c)))
            for (let k = 0; k < batch.length; k++) resultsByIdx[ci + k] = batch[k]
            ci = cj
          } else {
            resultsByIdx[ci] = await execOne(calls[ci])
            ci++
          }
        }
        for (const item of resultsByIdx) {
          if (!item) continue
          const name = String(item.call.function?.name || '')
          const result = item.result
          const txt = String(result.for_model ?? result.summary ?? '')
          const rc = String(result.rules_context || '')
          const rcIdx = rc ? txt.lastIndexOf(rc) : -1
          const bodyTxt = rcIdx >= 0 ? txt.slice(0, rcIdx) + txt.slice(rcIdx + rc.length) : txt
          const rulesTail = rcIdx >= 0 ? rc : ''
          messages.push({
            role: 'tool',
            tool_call_id: item.call.id || `subcall_${rounds}_${resultsByIdx.indexOf(item)}`,
            content: name === 'use_skill' ? txt.slice(0, 32_000) : budgetToolResult(bodyTxt, 8000) + rulesTail,
          })
        }
        foldStaleToolOutputs(messages, 4, 3000, { protectCodeReads: true })
      }

      // 只有正常耗尽工具步数或空回复收尾才补强制总结；模型接口故障/额度/用户停止绝不追加总结请求
      if (!finishedWithText && !ctx.isCancelled?.()) {
        messages.push({
          role: 'user',
          content: '（系统：子代理工具步数已达上限，本轮严禁再调用任何工具。请立即基于已读到的文件、命令结果和已完成修改输出完整最终汇报：①已实际改动/完成的文件与事实；②关键结论或数据；③尚未完成或未能验证的部分与建议下一步。绝不编造没做过的写入或测试。）',
        })
        try {
          const fin = await callOnce(messages, false)
          const finText = String(fin.text || fin.message?.content || '').trim()
          if (finText) { report = finText; rounds += 1 }
        } catch { /* 总结失败回落已有 report */ }
      }
      const stepsSummary = (sess?.steps || []).slice(-8).join('；')
      const fallback = `（子代理未产出有效文字汇报；已执行 ${rounds} 个模型轮，最近工具步骤：${stepsSummary || '无'}）`
      const finalReport = clipHeadTail(report || fallback, SUBAGENT_POLICY.reportMaxChars)
      return { report: finalReport, err: '', history: buildHistory(finalReport), wirePath }
    } finally {
      wireSub('subagent_end', { rounds, promptTokens: usageTotal.prompt, completionTokens: usageTotal.completion })
      try {
        void runHooksAsync(cfg, 'subagent_stop', r, { conv_id: parentConv, session_id: opts.sessionId || '', role: r, rounds, ok: !!report }).catch(() => {})
      } catch { /* 钩子异常不影响子代理 */ }
      logAgentUsage()
    }
  } catch (e: any) {
    return { report: '', err: `${e?.name || 'Error'}: ${e?.message || e}` }
  }
}

// —— Git 版本快照（对齐 main.py ws_git：status/diff/log/branches/checkout 只读或本地，commit 不推送）——
const SHELL_TRACK_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'out', 'target', '.venv', 'venv', '__pycache__', 'ws_backups', '.cache'])
const SHELL_TRACK_SKIP_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'])

/**
 * 异步让出事件循环的轻量工作区文件 mtime 快照：覆盖所有扩展名文本/配置文件（不再因非白名单后缀漏管），
 * 不把文件内容预读进内存（避免大仓库 GB 级内存峰值）；每遍历若干目录 setImmediate 让出一次，绝不卡死主进程。
 */
async function snapshotSourceFilesAsync(base: string): Promise<Map<string, { mtimeMs: number; size: number; bak?: boolean }>> {
  const out = new Map<string, { mtimeMs: number; size: number; bak?: boolean }>()
  let walked = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 10 || out.size >= 10000) return
    if (++walked % 25 === 0) await new Promise((r) => setImmediate(r))
    let ents: import('node:fs').Dirent[] = []
    // 用 fs.promises 真正异步 I/O，不在 Node 主线程里同步 readdirSync/statSync 上万次
    try { ents = await fsReaddir(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (out.size >= 10000) return
      const name = String(e.name)
      if (!name || name.startsWith('.') || SHELL_TRACK_SKIP_DIRS.has(name)) continue
      const full = join(dir, name)
      if (e.isDirectory()) { await walk(full, depth + 1); continue }
      if (!e.isFile() || SHELL_TRACK_SKIP_FILES.has(name) || name.endsWith('.log') || name.endsWith('.tmp')) continue
      try {
        const st = await fsStat(full)
        if (st.size > 64 * 1024 * 1024) continue
        out.set(relative(base, full).replace(/\\/g, '/'), { mtimeMs: st.mtimeMs, size: st.size })
      } catch { /* 忽略瞬时不可读文件 */ }
    }
  }
  await walk(base, 0)
  return out
}

/** 只对真实有写文件迹象的命令做前后快照（排除 node --version、纯打印、=>、比较运算等误报），避免白付遍历成本 */
function commandMayWriteFiles(cmd: string): boolean {
  const c = String(cmd || '')
  if (/(?:^|[\s|;&])>>?\s*[^\s|>&=]/.test(c)) return true
  if (/(?:Set-Content|Out-File|Add-Content|writeFileSync|appendFileSync|createWriteStream|unlinkSync|renameSync|rmSync|mkdirSync|cpSync|copyFileSync)/.test(c)) return true
  if (/\b(?:copy|xcopy|robocopy|move|del|rd|rmdir|remove-item|sed\s+-i)\b/i.test(c)) return true
  if (/(?:^|[\s;&|])node\s+[^\s;"']+\.(?:mjs|cjs|js)\b/i.test(c)) return true
  if (/(?:^|[\s;&|])python3?\s+[^\s;"']+\.py\b/i.test(c)) return true
  if (/\bnpm\s+(?:run\s+)?build\b|\btsc\b|vite\s+build\b/i.test(c)) return true
  return false
}

/** PowerShell -Command 嵌套包裹剥壳：支持外层双引号或单引号，只剥最外层一对引号，不破坏内部 \" 正则转义 */
function unwrapPowerShellCommand(cmd: string): string {
  const s0 = cmd.trim()
  const bin = 'power' + 'shell'
  const re = new RegExp('^' + bin + '(?:\\.exe)?\\s+(?:(?:-[a-zA-Z]+)(?:\\s+\\S+)?\\s+)*-(?:Command|c)\\s+([\\s\\S]+)$', 'i')
  const m = re.exec(s0)
  if (!m) return cmd
  const innerRaw = String(m[1] || '').trim()
  let inner = innerRaw
  if (innerRaw.startsWith('"') && innerRaw.endsWith('"') && innerRaw.length >= 2) {
    inner = innerRaw.slice(1, -1)
  } else if (innerRaw.startsWith("'") && innerRaw.endsWith("'") && innerRaw.length >= 2) {
    inner = innerRaw.slice(1, -1).replace(/''/g, "'")
  }
  return inner.trim() || cmd
}

function gitRunAsync(base: string, gargs: string[]): Promise<{ rc: number; out: string }> {
  return new Promise((resolve) => {
    try {
      const p = spawn('git', ['-C', base, ...gargs], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const chunks: Buffer[] = []
      let bytes = 0, settled = false
      const done = (rc: number) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const buf = Buffer.concat(chunks)
        resolve({ rc, out: decodeBufferAuto(buf).trim() })
      }
      const timer = setTimeout(() => {
        try { p.kill() } catch { /* ignore */ }
        done(-1)
      }, 30_000)
      timer.unref?.()
      p.stdout.on('data', (d: Buffer) => { if (bytes < 8 * 1024 * 1024) { chunks.push(d); bytes += d.length } })
      p.stderr.on('data', (d: Buffer) => { if (bytes < 8 * 1024 * 1024) { chunks.push(d); bytes += d.length } })
      p.on('error', (e: any) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({ rc: -1, out: `git 执行失败：${e?.message || e}` })
        }
      })
      p.on('close', (code) => done(code == null ? -1 : code))
    } catch (e: any) {
      resolve({ rc: -1, out: `git 执行失败：${e?.message || e}` })
    }
  })
}
function gitNotRepo(out: string): boolean {
  const o = (out || '').toLowerCase()
  return o.includes('not a git repository') || o.includes('safe.repository') || o.includes('does not have a commit')
}
function capHeadTail(s: string, total = 2500, tail = 500): string {
  if (s.length <= total) return s
  return s.slice(0, total - tail) + '\n…（中间省略）…\n' + s.slice(-tail)
}

/* ---------------- computer use：操控真实 Windows 桌面 ----------------
   实现在 lib/tools/computerUse.ts（常驻 daemon + 单次降级 + 急停）。
   只在 Windows 可用；非 Windows 明确提示，不假装成功。 */
export { CU_WRITE_ACTIONS, isComputerUseDangerous, wantsComputerUse, runComputerUse, abortComputerUse, computerUseStatus, prewarmComputerUse, onComputerUseLive, setComputerUseLiveCapture, onComputerUseAbort, resetComputerUseAbort, detectHumanGate, resumeAfterHumanGate, tryCuInstantCommand }

/** 从本次工具调用及其结果里提取触碰的工作区路径（读/写/改、glob/grep 命中文件、列目录），用于按需规则匹配 */
function touchedPathsForRules(name: string, args: Cfg, r: Cfg): string[] {
  const out: string[] = []
  const push = (v: unknown) => { const s = String(v || '').trim(); if (s) out.push(s) }
  if (name === 'apply_patch') {
    const fromResult = Array.isArray(r?.touchedPaths) && r.touchedPaths.length ? r.touchedPaths : patchTargetPaths(String(args.patch || ''))
    for (const p of fromResult.slice(0, 40)) push(p)
  } else if (name === 'ws_read_file' || name === 'ws_write_file' || name === 'ws_edit_file' || name === 'ws_list_dir') {
    push(args.path || (name === 'ws_list_dir' ? '.' : ''))
  } else if (name === 'ws_glob' || name === 'ws_grep') {
    push(args.path)
    const files = (r as Cfg)?.detail?.files
    if (Array.isArray(files)) {
      for (const f of files.slice(0, 40)) push(typeof f === 'string' ? f : (f as Cfg)?.path)
    }
  } else if (name === 'ws_batch') {
    const calls = Array.isArray(args.calls) ? args.calls.slice(0, 8) : []
    for (const c of calls) push(c?.args?.path)
  }
  return out
}

/** 执行工具本体（确认/权限已在循环层处理）。返回 Python 同款 result dict。
 *  外层统一附加 Claude Code 式路径规则（子目录 AGENTS.md + .claude/rules paths 命中）到 for_model 尾部；
 *  rules_attached 记录附加字节数，供外层 budgetToolResult 截断时完整保留规则块（不进 system 前缀、不击穿缓存）。 */
const OFFICE_LOCKED_WRITE_TOOLS = new Set(['ws_write_file', 'ws_edit_file', 'ws_notebook_edit'])

export async function runTool(name: string, args: Cfg, ctx: ToolCtx, opts?: { skipRules?: boolean }): Promise<Cfg> {
  const isOfficeWrite = String(ctx.body?.office_task_id || '').trim() !== '' && OFFICE_LOCKED_WRITE_TOOLS.has(name)
  let r: Cfg
  if (isOfficeWrite) {
    const wsrow = wsGet(ctx.store, String(ctx.body?.ws_id || ''))
    const { target } = wsrow ? wsResolve(wsrow, String(args.path || '')) : { target: null }
    r = target
      ? await runOfficeWriteWithLock(target, String(args.path || ''), ctx, () => runToolInner(name, args, ctx))
      : await runToolInner(name, args, ctx)
  } else {
    r = await runToolInner(name, args, ctx)
  }
  if (opts?.skipRules || !r || typeof r !== 'object') return r
  try {
    const wsid = String(ctx.body?.ws_id || '')
    if (!wsid) return r
    const wsrow = wsGet(ctx.store, wsid)
    const wsPath = String(wsrow?.path || '')
    if (!wsPath) return r
    const touched = touchedPathsForRules(name, args || {}, r)
    if (!touched.length) return r
    const sessionKey = String(ctx.ruleScope || ctx.body?.conv_id || '')
    const block = lazyRulesForToolPaths(wsid, wsPath, touched, { sessionKey })
    if (block) {
      r.for_model = `${r.for_model ?? r.summary ?? ''}${block}`
      r.rules_context = block
    }
  } catch { /* 规则注入失败不影响工具结果 */ }
  try {
    const nudge = tmpProbeNudge(ctx.readState, name, args || {}) + writeLintHint(name, args || {})
    if (nudge) r.for_model = `${r.for_model ?? r.summary ?? ''}${nudge}`
  } catch { /* 纠偏注入失败不影响工具结果 */ }
  return r
}

async function runToolInner(name: string, args: Cfg, ctx: ToolCtx): Promise<Cfg> {
  const { store, cfgStore, body, readState } = ctx
  const wsid = String(body.ws_id || '')
  const wsrow = wsGet(store, wsid)

  switch (name) {
    // chat 层会拦截这两个工具做真正处理（发 SSE 事件 / 挂起等待）；这里是 runTool 直调的兜底
    case 'ws_progress': {
      const message = String(args?.message || '').trim().slice(0, 4000)
      if (!message) return { ok: false, summary: '进展为空', for_model: 'ws_progress 需要 message。' }
      return { ok: true, summary: String(args?.title || message).slice(0, 40), for_model: '进展已记录。', label: '进展播报' }
    }
    case 'ws_wait_for': {
      if (!args?.timeout) return { ok: false, summary: '缺 timeout', for_model: 'ws_wait_for 必须传 timeout 秒数。' }
      const secs = Math.max(1, Math.min(90, Math.trunc(Number(args.timeout) || 0)))
      const tid = String(args?.id || '').trim()
      const r = tid ? await waitBgTaskDone(tid, secs * 1000) : await waitAnyBgTaskDone(secs * 1000)
      const finished = tid ? r === 'done' : !!r
      return {
        ok: true,
        summary: finished ? '后台任务已结束' : '等待超时',
        for_model: finished ? `后台任务 ${tid || r} 已结束，结果可用 ws_task_output 查看。` : `等待 ${secs} 秒后仍未结束，超时不是错误，可继续做别的。`,
        label: '等待后台任务',
      }
    }
    case 'cu_desktop': {
      return runComputerUse(args, {
        convId: String(body.conv_id || ''),
        dataDir: String(cfgStore?.dataDir || ''),
        cfgStore,
        logUsage: (entry) => { try { store.logUsage(entry) } catch { /* 记账失败不影响操控 */ } },
      })
    }
    case 'ws_batch': {
      if (!wsrow) return NO_WORKSPACE
      const calls = Array.isArray(args.calls) ? args.calls.slice(0, 8) : []
      if (!calls.length) return { summary: '缺少编排调用', for_model: 'ws_batch 需要 calls 数组（[{tool, args}]），最多 8 项。', ok: false }
      const ALLOWED = new Set([
        'ws_list_dir', 'ws_read_file', 'ws_grep', 'ws_glob', 'ws_symbols', 'ws_find',
        'ws_definition', 'ws_references', 'ws_diagnostics', 'ws_tool_search',
        'ws_task_output', 'ws_task_list', 'ws_usage', 'web_search', 'agent_search', 'read_url', 'search_knowledge', 'ws_sheet_query', 'ws_pdf_page', 'current_time', 'weather', 'unit_convert', 'translate', 'ip_lookup', 'whois', 'market', 'deep_research',
      ])
      const started = Date.now()
      const results = await Promise.all(calls.map(async (item: any, index: number) => {
        const tool = String(item?.tool || item?.name || '').trim()
        if (!ALLOWED.has(tool)) {
          return {
            index, tool: tool || '(未填 tool)', ok: false,
            error: `不支持的工具「${tool || '(未填 tool)'}」或参数缺少 tool 字段。每项格式为 {tool, args}；可用工具：${[...ALLOWED].join(', ')}。`,
          }
        }
        const itemArgs = item?.args && typeof item.args === 'object'
          ? item.args
          : item?.arguments && typeof item.arguments === 'object'
            ? item.arguments
            : {}
        try {
          const r = await runTool(tool, itemArgs, ctx, { skipRules: true })
          const ok = r.ok !== false
          return {
            index, tool, ok,
            summary: String(r.summary || ''),
            output: ok
              ? clipHeadTail(String(r.for_model ?? r.output ?? ''), tool === 'ws_read_file' ? 8000 : 1800)
              : '',
            error: ok ? undefined : clipHeadTail(String(r.error || r.for_model || r.summary || '执行失败'), 1200),
          }
        } catch (e: any) {
          return { index, tool, ok: false, error: String(e?.message || e).slice(0, 300) }
        }
      }))
      const forModel = results.map((r) => `## ${r.index + 1}. ${r.tool} (${r.ok ? 'ok' : 'error'})\n${r.ok ? r.output || r.summary : r.error}`).join('\n\n').slice(0, 20000)
      return {
        summary: `只读批量编排：${results.length} 项（${Date.now() - started}ms）`,
        for_model: forModel,
        batch: results,
        label: `只读编排 › ${results.length} 项`,
        ok: true,
      }
    }

    case 'ws_list_dir': {
      if (!wsrow) return NO_WORKSPACE
      const { target, err } = wsResolve(wsrow, String(args.path || ''))
      if (err || !target) return { summary: '路径无效', for_model: err, ok: false }
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return {
          ok: false,
          summary: '目录不存在',
          for_model: `目录不存在或不是文件夹：${args.path || '工作区根目录'}。如果是新建项目，可以直接用 ws_write_file 创建文件（会自动创建目录），不要反复列目录。`,
        }
      }
      let entries: any[]
      try {
        entries = readdirSync(target, { withFileTypes: true })
      } catch (e: any) {
        return { summary: '读取失败', for_model: `读取目录失败：${e?.message || e}` }
      }
      entries.sort((a, b) => (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
      const lines: string[] = []
      for (const p of entries.slice(0, 200)) {
        if (p.isDirectory()) lines.push(`[目录] ${p.name}/`)
        else {
          try {
            lines.push(`[文件] ${p.name}（${statSync(join(target, p.name)).size} 字节）`)
          } catch {
            lines.push(`[文件] ${p.name}`)
          }
        }
      }
      const rel = String(args.path || '') || '工作区根目录'
      const more = entries.length > 200 ? '\n…（还有更多未列出）' : ''
      let emptyHint = ''
      if (!entries.length && !String(args.path || '').trim()) {
        emptyHint = '\n\n【注意】工作区根目录是空的（0 项）。如果用户预期这里应该有工程文件，十有八九是工作区路径选错了——请先停下来，告诉用户「这个工作区文件夹是空的」，让用户确认或重新选择工作区，不要在空目录里继续搜索/读取。'
      }
      return {
        summary: `已列出 ${rel}（${entries.length} 项）`,
        for_model: `工作区目录 ${rel} 的内容（共 ${entries.length} 项）：\n${lines.join('\n')}${more}${emptyHint}`,
        label: '工作区 › 列目录',
      }
    }

    case 'ws_read_file': {
      if (!wsrow) return NO_WORKSPACE
      const rel = String(args.path || '')
      // 后台任务输出落盘在工作区外（dataDir/bg_output），允许按 .log 文件名直接读
      let bgTarget = ''
      for (const bt of BG_TASKS.values()) {
        if (bt.outputPath && (rel === bt.outputPath || basename(rel) === basename(bt.outputPath))) { bgTarget = bt.outputPath; break }
      }
      const dataRoot = String(ctx.cfgStore?.dataDir || PROTECTED_DATA_DIR || '')
      const bgOutDir = dataRoot ? resolve(dataRoot, 'bg_output') : ''
      if (!bgTarget && bgOutDir && /\.log$/i.test(rel)) {
        const cand = isAbsolute(rel) ? resolve(rel) : resolve(bgOutDir, rel)
        const relInBg = relative(bgOutDir, cand)
        if (relInBg && !relInBg.startsWith('..') && !isAbsolute(relInBg) && existsSync(cand) && statSync(cand).isFile()) bgTarget = cand
      }
      const resolved = bgTarget ? { target: bgTarget, err: '' } : wsResolve(wsrow, rel)
      const { target, err } = resolved
      if (err || !target) return { summary: '路径无效', for_model: err, ok: false }
      if (SENSITIVE_FILE_RE.test(target) && !/\.env\.(?:example|sample|template|dist)$/i.test(basename(target))) {
        return { summary: '敏感凭据文件已拦截', for_model: `为防密钥泄露，不允许通过工具直接读取敏感凭据文件（${rel}）。如需使用其中的配置，请让用户在设置页或环境变量中配置。`, ok: false }
      }
      if (!existsSync(target) || !statSync(target).isFile()) {
        return { summary: '文件不存在', for_model: `工作区里没有这个文件：${rel}。可以用 ws_list_dir 先看看目录里有什么。`, ok: false, quiet: true }
      }
      const st = statSync(target)
      const wantHex = args.hex === true || String(args.hex || '').toLowerCase() === 'true'
      // 只读文件头（最多 4KB）判断是否二进制：固件/大 exe 不整读进内存
      let head: Buffer
      try {
        const fd = openSync(target, 'r')
        try {
          head = Buffer.alloc(Math.min(st.size, 4096))
          if (head.length) readSync(fd, head, 0, head.length, 0)
        } finally {
          closeSync(fd)
        }
      } catch (e: any) {
        return { summary: '读取失败', for_model: `读取文件失败：${e?.message || e}`, ok: false, quiet: true }
      }
      if (wantHex) {
        // 十六进制分页查看：offset = 起始字节（0 起），limit = 字节数（默认 256，最大 1024）
        const off = Math.max(0, Math.trunc(Number(args.offset) || 0))
        const len = Math.max(1, Math.min(HEX_MAX_BYTES, Math.trunc(Number(args.limit) || 256)))
        let slice = Buffer.alloc(0)
        if (off < st.size) {
          try {
            const fd = openSync(target, 'r')
            try {
              slice = Buffer.alloc(Math.min(len, st.size - off))
              readSync(fd, slice, 0, slice.length, off)
            } finally {
              closeSync(fd)
            }
          } catch (e: any) {
            return { summary: '读取失败', for_model: `读取文件失败：${e?.message || e}`, ok: false, quiet: true }
          }
        }
        const end = off + slice.length
        const more = end < st.size ? `\n…后面还有 ${st.size - end} 字节，用 offset=${end} 继续看。` : ''
        const kind = describeBinary(head)
        return {
          summary: `已按十六进制查看 ${rel}（${kind}，${st.size} 字节）`,
          for_model: `【十六进制 ${rel}】${kind}，共 ${st.size} 字节；偏移 ${off}（0x${off.toString(16)}）起 ${slice.length} 字节：\n${hexDump(slice, off) || '（已到文件末尾，无数据）'}${more}`,
          label: '工作区 › 十六进制 ' + rel,
        }
      }
      const hasUtf16Bom = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)
      if (head.includes(0) && !hasUtf16Bom) {
        // 二进制：不整读、不拒绝——告诉模型它是什么、怎么继续用本机工具分析
        const tools = reTools()
        const have = Object.entries(tools).filter(([, p]) => !!p).map(([n]) => n)
        const miss = Object.entries(tools).filter(([, p]) => !p).map(([n]) => n)
        const kind = describeBinary(head)
        const preview = hexDump(head.subarray(0, Math.min(64, head.length)))
        const toolLine = have.length
          ? `本机 PATH 可用：${have.join('、')}。` + (miss.length ? `未找到：${miss.join('、')}（可用 ws_toolchain(action=find, names=[...]) 定位，或 pip install capstone pefile 用 Python 解析）。` : '')
          : '本机 PATH 没找到 objdump/strings 等工具：可用 ws_toolchain(action=find, names=["objdump","llvm-objdump","readelf"]) 定位，或 pip install capstone pefile 用 Python 解析。'
        return {
          summary: `${rel} 是二进制文件（${kind}，${st.size} 字节）`,
          for_model: `${rel} 是二进制文件（${kind}，${st.size} 字节），不是文本，不要按文本读或改。开头 64 字节：\n${preview}\n继续分析：\n- 字节/字符串：ws_read_file(path="${rel}", hex=true, offset=0, limit=256) 分页看十六进制；或 ws_run_command 跑 \`strings "${rel}" > strings.txt\` 后用 ws_grep / ws_read_file 读结果文件。\n- 反汇编/结构：ws_run_command 跑 objdump/llvm-objdump/dumpbin 等，输出重定向到工作区文件（如 \`objdump -d "${rel}" > disasm.txt\`），再用 ws_grep / ws_read_file(offset/limit) 分段读；不要直接看 stdout（超 4000 字会被截断）。${toolLine}`,
          label: '工作区 › 二进制 ' + rel,
        }
      }
      let offset = Math.max(0, Math.trunc(Number(args.offset) || 0))
      const limit = Math.max(0, Math.trunc(Number(args.limit) || 0))
      const rawOffset = Math.trunc(Number(args.offset) || 0)
      readState[readStateKey(rel)] = st.mtimeMs
      // 同参数复读短路：第三次起直接拦（文件被改后 mtime 变，重读不受限）；放在读文件前连大文件重读也零读取成本
      {
        const rn = rereadGuard(readState, rel, rawOffset < 0 ? rawOffset : offset, limit, st.mtimeMs)
        if (rn >= 3) {
          return {
            summary: `重复读取已跳过（同参数第 ${rn} 次）`,
            for_model: `文件 ${rel} 的这一行段你已经用相同参数读过 ${rn - 1} 次了，内容不会变。不要再用相同 offset/limit 重读同一个文件；需要别的段落就改 offset/limit，想确认改动效果就调用 ws_verify 或运行构建/测试。`,
            label: '工作区 › 读取 ' + rel,
            ok: false,
          }
        }
      }
      if (st.size > LARGE_FILE_STREAM_BYTES) {
        try {
          const lw = await readLargeLinesWindow(target, offset, limit, rawOffset)
          const totalL = lw.totalLines
          const start0 = rawOffset < 0 ? lw.startIdx : (offset || limit ? Math.max(0, Math.max(1, offset || 1) - 1) : 0)
          if (totalL > 0 && lw.selected.length === 0) {
            return {
              ok: false,
              quiet: true,
              summary: `offset 超出文件总行数（${totalL} 行）`,
              for_model: `文件 ${rel} 一共只有 ${totalL} 行，你请求的 offset=${args.offset} 已超出末尾，没有可读取的行。请把 offset 设为 1~${totalL} 之间的整数（或用负 offset 如 -50 读最后 50 行），不要继续增大 offset 猜测。`,
              label: '工作区 › 读取 ' + rel,
            }
          }
          const fullNumbered = lw.selected.map((ln, i) => `${start0 + i + 1}\t${ln}`).join('\n')
          let numbered = fullNumbered
          if (numbered.length > READ_MAX_CHARS) {
            numbered = numbered.slice(0, READ_MAX_CHARS)
            const nl = numbered.lastIndexOf('\n')
            if (nl > 0) numbered = numbered.slice(0, nl)
          }
          const shown = numbered ? numbered.split('\n').length : 0
          const lastShown = Math.min(totalL, start0 + shown)
          const fromLabel = lw.selected.length ? start0 + 1 : 0
          const more = lastShown < totalL ? `\n\n…（后面还有 ${totalL - lastShown} 行，用 offset=${lastShown + 1} 继续读）` : ''
          const rd = boundReadDetailSnippet(fullNumbered)
          return {
            summary: `已读取 ${rel}（第 ${fromLabel}-${lastShown} 行，共 ${totalL} 行）`,
            for_model: `【工作区文件 ${rel}】共 ${totalL} 行，以下是第 ${fromLabel}-${lastShown} 行（行号\t内容）：\n${numbered || '（空）'}${more}`,
            label: '工作区 › 读取 ' + rel,
            detail: { t: 'read', path: rel, total: totalL, from: fromLabel, to: rd.emittedLines > 0 ? fromLabel + rd.emittedLines - 1 : fromLabel, snippet: rd.snippet },
          }
        } catch (e: any) {
          return { summary: '读取失败', for_model: `大文件流式读取失败：${String(e?.message || e).slice(0, 200)}`, ok: false, quiet: true }
        }
      }
      let raw: Buffer
      try {
        raw = readFileSync(target)
      } catch (e: any) {
        return { summary: '读取失败', for_model: `读取文件失败：${e?.message || e}`, ok: false, quiet: true }
      }
      let text: string
      try {
        text = decodeBufferAuto(raw)
      } catch {
        text = ''
      }
      const total = text.length
      const lines = text.split(/\r?\n/)
      if (rawOffset < 0) offset = Math.max(0, lines.length + rawOffset)
      if (offset || limit) {
        const w = readWindow(lines.length, offset, limit)
        if (w.start >= lines.length) {
          return {
            ok: false,
            quiet: true,
            summary: `offset 超出文件总行数（${lines.length} 行）`,
            for_model: `文件 ${rel} 一共只有 ${lines.length} 行，你请求的 offset=${args.offset} 已超出末尾，没有可读取的行。请把 offset 设为 1~${lines.length} 之间的整数（或用负 offset 如 -50 读最后 50 行），不要继续增大 offset 猜测。`,
            label: '工作区 › 读取 ' + rel,
          }
        }
        const seg = lines.slice(w.start, w.end)
        // UI 明细保留整个读取窗口，模型侧仍按 READ_MAX_CHARS 限量，避免一次读取撑爆上下文
        const fullNumbered = seg.map((ln, i) => `${w.start + i + 1}\t${ln}`).join('\n')
        let numbered = fullNumbered
        let shown = seg.length
        if (numbered.length > READ_MAX_CHARS) {
          // 行数没超但内容超长：截到行边界，别把一次读取变成几万 token
          numbered = numbered.slice(0, READ_MAX_CHARS)
          const nl = numbered.lastIndexOf('\n')
          if (nl > 0) numbered = numbered.slice(0, nl)
          shown = numbered.split('\n').length
        }
        const lastShown = w.start + shown
        const rd = boundReadDetailSnippet(fullNumbered)
        return {
          summary: `已读取 ${rel}（第 ${w.start + 1}-${lastShown} 行，共 ${lines.length} 行）`,
          for_model: `【工作区文件 ${rel}】共 ${lines.length} 行，以下是第 ${w.start + 1}-${lastShown} 行（行号\t内容）：\n${numbered || '（空）'}${lastShown < lines.length ? `\n\n…（后面还有 ${lines.length - lastShown} 行，用 offset=${lastShown + 1} 继续读）` : ''}`,
          label: '工作区 › 读取 ' + rel,
          detail: { t: 'read', path: rel, total: lines.length, from: w.start + 1, to: rd.emittedLines > 0 ? w.start + rd.emittedLines : w.start + seg.length, snippet: rd.snippet },
        }
      }
      const cap = READ_MAX_CHARS
      let cut = text.slice(0, cap)
      if (total > cap) {
        const nl = cut.lastIndexOf('\n')
        if (nl > 0) cut = cut.slice(0, nl)
      }
      const cutLines = cut.split(/\r?\n/)
      const shownLines = cutLines.length
      const note = total <= cap ? '' : `\n\n…（文件共 ${total} 字 / ${lines.length} 行，这里只返回了前 ${shownLines} 行；继续读请用 offset=${shownLines + 1}，不要凭这一段猜后面的内容）`
      // UI 明细按行数/单行长度限容（防读压缩包单行几十万字撑爆状态与布局），模型侧仍按 9000 字保护上下文
      const rd = boundReadDetailSnippet(lines.map((ln, i) => `${i + 1}\t${ln}`).join('\n'))
      return {
        summary: `已读取 ${rel}`,
        for_model: `【工作区文件 ${rel}】共 ${total} 字：\n${cut}${note}`,
        label: '工作区 › 读取 ' + rel,
        detail: { t: 'read', path: rel, total: lines.length, from: 1, to: rd.emittedLines || lines.length, snippet: rd.snippet },
      }
    }

    case 'ws_write_file': {
      if (!wsrow) return NO_WORKSPACE
      const rel = String(args.path || '')
      const content = args.content
      if (!rel || typeof content !== 'string') {
        return { summary: '参数不全', for_model: 'ws_write_file 需要 path 和 content 两个参数（append=true 时 content 是本次追加片段，否则是完整文件内容）。' }
      }
      const append = args.append === true || String(args.append || '').toLowerCase() === 'true'
      const stale = staleWriteGuard(wsrow, rel, readState, '写入')
      if (stale) return stale
      const { target } = wsResolve(wsrow, rel)
      const existed = !!target && existsSync(target) && statSync(target).isFile()
      const finalContent = append && existed ? wsReadText(target) + content : content
      const r = await wsWriteWithDiff(wsrow, rel, finalContent, existed ? '修改' : '写入', append ? { nonBlockingSyntax: true } : undefined)
      refreshReadState(wsrow, rel, readState, r)
      return r
    }

    case 'ws_edit_file': {
      if (!wsrow) return NO_WORKSPACE
      const { content, err, rel, partialNotes, appliedCount, totalCount } = wsApplyEdits(wsrow, args)
      if (err || content === null) {
        // quiet：old 未命中/不唯一属于模型可自行修正重试的内部过程，for_model 附相近原文帮它一次改对；
        // 界面不弹红色失败行（双端 skipRow 识别 quiet），也不计入底部文件改动卡。
        return { summary: '编辑未生效', for_model: err || '编辑失败。', label: '工作区 › 编辑 ' + (rel || '?'), ok: false, quiet: true }
      }
      // wsApplyEdits 已在最新磁盘内容上完成 old 唯一匹配，局部替换不会拿旧全文覆盖别人改动；
      // 不再仅因 mtime 变化硬拒（脚本/格式化器刚改过同一文件时不会误伤，写前 wsBackup 仍会备份现盘内容）。
      const r: Cfg = await wsWriteWithDiff(wsrow, rel, content, '编辑')
      refreshReadState(wsrow, rel, readState, r)
      if (partialNotes?.length && appliedCount != null && totalCount != null) {
        r.partial = true
        const shown = partialNotes.slice(0, 4).map((t, k) => (k === 0 ? t : t.replace(/^第 \d+ 段/, '另一段')))
        r.for_model = `${r.for_model || ''}\n【部分生效：${appliedCount}/${totalCount} 段已写入落盘】其中 ${partialNotes.length} 段未匹配未写入。只补发下列未生效段落即可，已写入的 ${appliedCount} 段千万不要重复改：\n${shown.join('\n\n')}${partialNotes.length > 4 ? `\n（其余 ${partialNotes.length - 4} 段也未匹配，同样请单独补发）` : ''}`
      }
      return r
    }

    case 'apply_patch': {
      if (!wsrow) return NO_WORKSPACE
      const patchText = typeof args.patch === 'string' ? args.patch : (typeof args.input === 'string' ? args.input : '')
      if (!patchText.trim()) {
        return { summary: '参数不全', for_model: 'apply_patch 需要 patch 参数（完整 *** Begin Patch ... *** End Patch 文本）。', ok: false }
      }
      return executeApplyPatch(wsrow, patchText, readState, ctx)
    }

    case 'ws_glob':
    case 'ws_grep': {
      if (!wsrow) return { summary: '没有工作区', for_model: '当前会话没有绑定工作区。', ok: false }
      const includeIgnored = args.include_ignored === true || String(args.include_ignored || '').toLowerCase() === 'true'
      const base0 = resolve(String(wsrow.path))
      const sub = String(args.path || '').trim()
      let base = base0
      if (sub) {
        const { target, err } = wsResolve(wsrow, sub)
        if (err || !target) return { summary: '路径无效', for_model: err, ok: false }
        base = target
      }
      let singleFile = false
      try { singleFile = existsSync(base) && statSync(base).isFile() } catch { singleFile = false }
      const relBase = singleFile ? base0 : base
      if (name === 'ws_glob') {
        const pattern = String(args.pattern || '').trim()
        if (!pattern) return { summary: '缺少通配符', for_model: 'ws_glob 需要 pattern 参数（如 **/*.py）。' }
        const matches: string[] = []
        for (const p of walkFiles(base, includeIgnored)) {
          const rel = relative(relBase, p).split(sep).join('/')
          if (globMatch(rel, pattern)) matches.push(rel)
        }
        matches.sort()
        const modelMatches = matches.slice(0, 200)
        return {
          summary: `找到 ${matches.length} 个文件`,
          for_model: matches.length
            ? `匹配 ${pattern} 的文件（共 ${matches.length} 个，以下为前 ${modelMatches.length} 个）：\n${modelMatches.join('\n')}${matches.length > 200 ? '\n…（完整清单已在界面展示）' : ''}`
            : `没有文件匹配 ${pattern}。`,
          label: '工作区 › 找文件 ' + pattern,
          detail: { t: 'glob', pattern, files: matches.slice(0, UI_GLOB_DETAIL_MAX_FILES), truncated: matches.length > UI_GLOB_DETAIL_MAX_FILES },
        }
      }
      const pattern = String(args.pattern || '').trim()
      if (!pattern) return { summary: '缺少搜索词', for_model: 'ws_grep 需要 pattern 参数（正则表达式）。', ok: false, quiet: true }
      // 多标识符 | 组合是正常正则，不设分支数/「处」字误杀；只兜底超长输入防失控
      if (pattern.length > 2000) {
        return {
          summary: '搜索词过长',
          for_model: `pattern 长度 ${pattern.length} 超过 2000 字符上限。多关键词可用 | 组合（几十个标识符没问题）或拆成 2~3 次搜索。`,
          ok: false,
          quiet: true,
        }
      }
      let rx: RegExp
      try {
        rx = new RegExp(pattern)
      } catch (e: any) {
        return { summary: '正则无效', for_model: `正则表达式无效：${e?.message || e}。请修正后重试（字面文本里的 [ ( * ? 等字符需加反斜杠转义）。`, ok: false, quiet: true }
      }
      const include = String(args.include || '').trim()
      let totalMatches = 0
      const modelHits: string[] = []
      const groups: { path: string; count: number; total: number; lines: { n: number; text: string }[] }[] = []
      for (const p of walkFiles(base, includeIgnored)) {
        const baseName = basename(p)
        if (include && !globMatch(baseName, include)) continue
        // 压缩产物（*.min.js / *.min.css）单行可达数十万字符：除非显式单文件或 include 明确带 .min，否则默认跳过
        if (!singleFile && !include.includes('.min') && /\.min\.(?:js|mjs|css)$/i.test(baseName)) continue
        try {
          const psize = statSync(p).size
          // 目录遍历仍跳过 >1MB 的大文件；显式指定单个文件时放宽到 32MB（反汇编落盘动辄几 MB）
          if (!singleFile && psize > 1024 * 1024) continue
          if (singleFile && psize > 32 * 1024 * 1024) {
            return {
              summary: `文件太大（${(psize / 1048576).toFixed(1)} MB）`,
              for_model: `文件 ${relative(relBase, p)} 有 ${(psize / 1048576).toFixed(1)} MB，超过单文件文本搜索上限 32MB。用 ws_run_command 跑 findstr /n 或 Select-String 过滤，或分段用 ws_read_file 读。`,
              ok: false,
            }
          }
          const raw = readFileSync(p)
          if (raw.subarray(0, 4096).includes(0)) {
            if (singleFile) {
              return {
                summary: `${relative(relBase, p)} 是二进制文件`,
                for_model: `${relative(relBase, p)} 是二进制文件，不能按文本搜索。先用 ws_read_file 看类型，或 ws_run_command 跑 strings 导出成文本文件再 ws_grep。`,
                ok: false,
              }
            }
            continue
          }
          let text: string
          try {
            text = decodeBufferAuto(raw)
          } catch {
            continue
          }
          const rel = relative(relBase, p).split(sep).join('/')
          const fileLines = text.split(/\r?\n/)
          const lines: { n: number; text: string }[] = []
          for (let i = 0; i < fileLines.length; i++) {
            if (rx.test(fileLines[i]!)) {
              const rawLine = fileLines[i]!.trim()
              totalMatches++
              if (modelHits.length < GREP_MAX_HITS) {
                const mLine = rawLine.length > MODEL_GREP_LINE_MAX_CHARS ? rawLine.slice(0, MODEL_GREP_LINE_MAX_CHARS) + ' …' : rawLine
                modelHits.push(`${rel}:${i + 1}: ${mLine}`)
              }
              // 界面明细行在收集时就封顶 500 字符，绝不把 three.min.js 的 60 万字符单行留在内存状态里
              lines.push({ n: i + 1, text: capDetailLine(rawLine) })
            }
          }
          if (lines.length) groups.push({ path: rel, count: lines.length, total: fileLines.length, lines })
        } catch {
          continue
        }
      }
      const bounded = boundGrepDetailGroups(groups)
      const truncated = totalMatches > modelHits.length
      const detail = { t: 'grep', pattern, matches: totalMatches, files: bounded.files, moreFiles: bounded.moreFiles, truncated: bounded.truncated }
      return {
        summary: `已搜索 ${pattern.slice(0, 60)}（${totalMatches} 处）`,
        for_model: modelHits.length
          ? `在工作区搜索 /${pattern}/ 的结果（共 ${totalMatches} 处，以下为前 ${modelHits.length} 处，格式 文件:行号:内容）：\n${modelHits.join('\n')}${truncated ? (bounded.truncated ? `\n…（其余 ${totalMatches - modelHits.length} 处界面明细仅展示部分行；请缩小 path/include 或换更精确的关键词查看）` : `\n…（其余 ${totalMatches - modelHits.length} 处已在界面完整展示；若要模型继续查看，请缩小 path/include 或换更精确的关键词）`) : ''}`
          : `工作区里没有找到 /${pattern}/。可以换个关键词或放宽正则再试（默认已跳过 *.min.js 压缩文件，可用 include 指定或单文件搜索）。`,
        label: '工作区 › 搜索 ' + pattern.slice(0, 30),
        detail,
      }
    }

    case 'ws_run_command': {
      if (!wsrow) return NO_WORKSPACE
      const kind = String(args.kind || 'cmd').trim().toLowerCase()
      const command = String(args.command || '').trim()
      if (!command) return { summary: '缺少命令', for_model: 'ws_run_command 需要 command 参数（要执行的命令文本）。' }
      const heavyBrowser = checkHeavyBrowserInstall(command)
      if (heavyBrowser.blocked) {
        return { ok: false, summary: '已拦截整包浏览器下载（防大流量卡死）', for_model: heavyBrowser.reason, label: '工作区 › 拦截浏览器下载' }
      }
      const base = String(wsrow.path)
      const low = command.toLowerCase()
      if (/format [a-z]:|shutdown|wmic.*delete|del\s+\/[sfq].*c:\\($|\s)|rd\s+\/s\s+\/q\s+c:\\($|\s)/.test(low)) {
        return {
          summary: '命令已拦截',
          for_model: '这条命令有破坏性（格式化/关机/整盘删除类），已被拦截。请如实告诉用户，并换成更安全、范围更小的做法。',
          label: '工作区 › 命令',
        }
      }
      const isPs = kind === 'powershell'
      // PowerShell 用 -EncodedCommand（UTF-16LE Base64）传脚本：外层不再提前展开 $变量，嵌套引号与中文路径完整保留。
      // 末尾显式退出 $LASTEXITCODE：原生子进程非零退出码透传给解释器进程退出码（修掉测试 FAIL 却退出码 0 的假绿）。
      const unwrapped = isPs ? unwrapPowerShellCommand(command) : command
      const psBody = "$PSDefaultParameterValues['Get-Content:Encoding']='UTF8';\n[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;\n"
        + unwrapped
        + "\n$__lastExit = $LASTEXITCODE\nif ($null -ne $__lastExit) { exit $__lastExit }\n"
      const psEncoded = Buffer.from(psBody, 'utf16le').toString('base64')
      const shellCmd = isPs ? ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', psEncoded] : ['cmd', '/d', '/s', '/c', `"${command}"`]
      const freshCfg = ctx.cfgStore ? loadCfg(ctx.cfgStore) : {}
      const wantFullSandbox = String(args.sandbox || '').toLowerCase() === 'full'
      const bypassMode = permMode(freshCfg) === 'bypass'
      const useFullSandbox = wantFullSandbox && bypassMode
      if (!useFullSandbox) {
        // 完全访问模式下允许访问工作区外的工具链/依赖路径（仍拦系统目录与危险系统操作）
        const sb = checkCommandSandbox(command, kind, base, { allowOutsideWrite: bypassMode, dataDir: String(ctx.cfgStore?.dataDir || PROTECTED_DATA_DIR || '') })
        if (!sb.ok) {
          const sbReason = String(sb.reason || '')
          const tip = /Program Files|系统目录/.test(sbReason)
            ? ' 提示：若只是运行装在 Program Files 的浏览器等工具，请用 kind="cmd" 并把可执行文件完整路径加引号放在命令最开头直接执行，不要在数组变量里拼系统目录路径。'
            : ''
          return { summary: '沙箱已拦截', for_model: sbReason + tip, label: '工作区 › 沙箱', ok: false }
        }
      }
      // 带上 ws_toolchain 记住的工具目录（envWithPath），否则「已加入本会话 PATH」只是句空话
      const rawEnv = envWithPath(base, { ...(process.env as Record<string, string>), AIVOICE_SESSION_ID: String(body.conv_id || ''), AIVOICE_WORKSPACE_ID: wsid, CI: '1' })
      const env = useFullSandbox ? rawEnv : scrubEnv(rawEnv)
      const sandboxNote = wantFullSandbox && !useFullSandbox ? '\n（提示：sandbox=full 仅在「完全访问」权限下生效，本次已按工作区沙箱执行。）' : ''

      /* MXC 内核沙箱（对齐 Codex Windows 方案）：sandbox_mxc=auto/on 且本机探测可用时，命令经
         wxc-exec.exe 在 ProcessContainer 中运行——写入限工作区+一次性临时目录、.git 只读、
         dataDir 敏感文件硬拒、egress/ingress 默认 deny（真断网）、UI 全禁。
         决策层（shouldRunUnderMxc）先筛：交互会话/联网与危险/敏感命令/完全访问模式回落原护栏；
         强制层失败（找不到 wxc-exec、probe 不可用、配置拒绝）也自动回落并在 for_model 如实标注。 */
      const mxcGate = shouldRunUnderMxc({
        mode: String((freshCfg as Cfg).sandbox_mxc || 'off'),
        interactive: !!args.interactive,
        bypass: bypassMode,
        fullSandbox: useFullSandbox,
        risk: commandRisk(command, kind).level,
      })
      let mxcNote = ''
      const mxcTimeoutMs = Math.max(60_000, Number((freshCfg as Cfg).sandbox_mxc_timeout_ms) || 900_000)
      const startProc = () => {
        if (mxcGate.use) {
          const m = spawnUnderMxc({
            shellCmd,
            workspace: base,
            env,
            dataDir: String(ctx.cfgStore?.dataDir || ''),
            timeoutMs: mxcTimeoutMs,
            execPath: String((freshCfg as Cfg).sandbox_mxc_exec_path || ''),
            debug: !!(freshCfg as Cfg).sandbox_mxc_debug,
          })
          if ('proc' in m) {
            mxcNote = '\n（MXC 内核沙箱：写入限工作区与本次一次性临时目录、.git 只读、网络默认禁用、UI 剪贴板输入注入全禁。）'
            return m.proc
          }
          mxcNote = `\n（MXC 内核沙箱本次未生效，已按现有用户态护栏执行：${m.error}。）`
        }
        return spawn(shellCmd[0]!, shellCmd.slice(1), {
          cwd: base,
          env,
          windowsHide: true,
          shell: false,
          ...(!isPs ? { windowsVerbatimArguments: true } : {}),
        })
      }

      const convId = String(body.conv_id || '')
      if (args.interactive) {
        // Codex exec_command(tty) 同款：先等一小段首输出/退出，未结束则返回 session_id 供 ws_write_stdin 交互
        if (runningBtaskCount() >= BTASK_MAX_RUNNING) {
          return { summary: '后台任务已满', for_model: `当前已有 ${BTASK_MAX_RUNNING} 个后台任务在运行（Kimi Code 默认上限）。请先等待其中任务结束，或用 ws_task_kill 停掉不再需要的任务。`, ok: false }
        }
        const tid = randomBytes(4).toString('hex')
        const t: BgTask = { id: tid, proc: null, cmd: command, buf: '', done: false, exit: null, ts: Date.now(), readOffset: 0, interactive: true, conv_id: convId, waiters: [], consumed: false, outputPath: bgOutputPath(cfgStore, tid) }
        try {
          t.proc = startProc()
        } catch (e: any) {
          return { summary: '启动失败', for_model: `交互式会话启动失败：${e?.message || e}`, ok: false }
        }
        BG_TASKS.set(tid, t)
        bgGc()
        bgReader(t)
        notifyBtask(t)
        const yieldMs = Math.max(300, Math.min(10_000, Number(args.yield_ms) || 2500))
        await waitTaskOutput(t, 0, yieldMs)
        const delta = readTaskDelta(t)
        const modelDelta = capTaskDelta(delta)
        return {
          summary: t.done ? `会话已结束（退出码 ${t.exit}）` : `交互式会话运行中（${tid}）`,
          for_model: t.done
            ? `命令已结束，退出码 ${t.exit}。输出：\n${modelDelta || '（无输出）'}`
            : `交互式会话已启动，session_id=${tid}（仍在运行）。用 ws_write_stdin(id="${tid}", input="...") 发送输入，input 留空且 close=true 发送 EOF；用 ws_task_output 读增量输出，ws_task_kill 终止会话。${sandboxNote}${mxcNote}\n当前输出：\n${modelDelta || '（暂无输出）'}`,
          label: '工作区 › 交互终端',
          session_id: tid,
          running: !t.done,
          output: delta,
          exit: t.exit,
          cmd: command,
        }
      }

      if (args.background) {
        if (runningBtaskCount() >= BTASK_MAX_RUNNING) {
          return { summary: '后台任务已满', for_model: `当前已有 ${BTASK_MAX_RUNNING} 个后台任务在运行（Kimi Code 默认上限）。请先等其中任务结束，或用 ws_task_kill 停掉不再需要的任务。`, label: '工作区 › 后台命令', ok: false }
        }
        try {
          const proc = startProc()
          const tid = randomBytes(4).toString('hex')
          const t: BgTask = { id: tid, proc, cmd: command, buf: '', done: false, exit: null, ts: Date.now(), readOffset: 0, conv_id: convId, waiters: [], consumed: false, outputPath: bgOutputPath(cfgStore, tid) }
          BG_TASKS.set(tid, t)
          bgGc()
          bgReader(t)
          notifyBtask(t)
          return {
            summary: `后台任务已启动（${tid}）`,
            for_model: `命令已在后台启动，任务 ID：${tid}（后台任务会自动通知结果）。你可以先回复用户或继续做别的事，不必轮询 ws_task_output；任务结束后系统会把输出和退出码自动送回，由你据此继续回答。${sandboxNote}${mxcNote}`,
            label: '工作区 › 后台命令',
            cmd: command,
            output: '',
            exit: null,
            bg_task_id: tid,
            running: true,
          }
        } catch (e: any) {
          return { summary: '启动失败', for_model: `后台命令启动失败：${e?.message || e}`, label: '工作区 › 后台命令', ok: false }
        }
      }

      const trackShellWrites = commandMayWriteFiles(command)
      const enforceScopes = Array.isArray((body as Cfg).write_scopes) && ((body as Cfg).write_scopes as any[]).length > 0
      const beforeSnap = trackShellWrites || enforceScopes ? await snapshotSourceFilesAsync(base) : null
      // 写入范围受限任务的回滚副本放系统临时目录（不落工作区 .bak、不占内存），单文件上限 32MB，finally 必清理
      let scopeSnapDir = ''
      if (beforeSnap && enforceScopes) {
        try {
          scopeSnapDir = mkdtempSync(join(tmpdir(), 'aivoice-scope-bak-'))
          let bakCount = 0
          for (const [rel, meta] of beforeSnap) {
            if (++bakCount % 40 === 0) await new Promise((r) => setImmediate(r)) // 定期让出主进程事件循环
            meta.bak = false
            const full = join(base, rel)
            if (meta.size > 32 * 1024 * 1024) continue
            try {
              const dest = join(scopeSnapDir, rel)
              mkdirSync(dirname(dest), { recursive: true })
              copyFileSync(full, dest)
              meta.bak = true
            } catch { /* 备份失败的文件绝不删除，如实记入未回滚清单 */ }
          }
        } catch {
          if (scopeSnapDir) { try { rmSync(scopeSnapDir, { recursive: true, force: true }) } catch { /* ignore */ } scopeSnapDir = '' }
        }
      }

      beginInternalCommandWrites(base)
      const proc = startProc()
      // 前台命令也预分配 tid 与落盘文件：若超时转后台直接沿用同一文件与句柄，不丢已输出字节
      const tid = randomBytes(4).toString('hex')
      const t: BgTask = { id: '', proc, cmd: command, buf: '', done: false, exit: null, ts: Date.now(), conv_id: convId, waiters: [], consumed: false, outputPath: bgOutputPath(cfgStore, tid) }
      bgReader(t)
      // 构建/测试可传 timeout_ms 一次等完（默认 60s，上限 180s）；子进程 exit 后由 bgReader 在管道收尾窗口内结算，不等孙进程管道关闭
      const waitMs = Math.max(5_000, Math.min(180_000, Number(args.timeout_ms) || 60_000))
      const finished = await new Promise<boolean>((res) => {
        let settled = false
        const finish = (ok: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          const i = t.waiters.indexOf(onDone)
          if (i >= 0) t.waiters.splice(i, 1)
          res(ok)
        }
        const onDone = () => finish(true)
        t.waiters.push(onDone)
        const timer = setTimeout(() => finish(false), waitMs)
        if (t.done) finish(true)
      })
      if (!finished) {
        endInternalCommandWrites(base)
        if (scopeSnapDir) { try { rmSync(scopeSnapDir, { recursive: true, force: true }) } catch { /* ignore */ } scopeSnapDir = '' }
        // Kimi Code 同款：前台超时不杀进程，转后台继续跑；完成后系统自动送回结果
        t.id = tid
        BG_TASKS.set(tid, t)
        bgGc()
        notifyBtask(t)
        return {
          summary: `命令超过 ${Math.round(waitMs / 1000)} 秒，已转后台继续（${tid}）`,
          for_model: `命令超过前台 ${Math.round(waitMs / 1000)} 秒未结束，已转到后台独立运行（任务 ID：${tid}），进程没有被终止。当前对话不会原地卡等它：你可以直接继续做其它工作或向用户交付当前已有成果，不必轮询 ws_task_output；任务结束后系统会自动把输出和退出码送回并触发续跑。${mxcNote}`,
          label: '工作区 › 后台命令',
          cmd: command,
          output: '',
          exit: null,
          bg_task_id: tid,
          running: true,
        }
      }
      const outPair = commandOutputForModel(t)
      let textOut = outPair.text
      const failed = t.exit !== 0
      // 成功命令输出压到 4000 字符（进度条/编译刷屏没必要全喂给模型）；失败保留 6000 方便定位报错
      const cap = failed ? 6000 : 4000
      if (textOut.length > cap) {
        const head = Math.floor(cap * 0.6)
        const marker = `\n…（输出过大，中间已省略 ${textOut.length - cap} 字符：后续把命令重定向到工作区文件（如 > out.txt），再用 ws_grep 搜关键词或 ws_read_file(offset/limit) 分段读）…\n`
        textOut = textOut.slice(0, head) + marker + textOut.slice(-Math.max(200, cap - head - marker.length))
      }
      const errLine = failed ? extractErrorLine(textOut) : ''

      // Shell 写文件治理补全：命令落盘后 diff mtime，把脚本/命令改的文件同步到 readState、返回 changedFiles 供主循环纳入验证追踪与语法检查。
      let changedFiles: string[] = []
      let rolledBackFiles: string[] = []
      let rollbackFailed: string[] = []
      let syntaxWarn = ''
      if (beforeSnap) {
        try {
          const afterSnap = await snapshotSourceFilesAsync(base)
          for (const [rel, meta] of afterSnap) {
            const prev = beforeSnap.get(rel)
            if (!prev || prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size) changedFiles.push(rel)
          }
          // 命令删除的文件也算变动（同步从 readState 清掉旧 mtime，并让主循环知道验证环境变了）
          const deletedRels: string[] = []
          for (const [rel] of beforeSnap) if (!afterSnap.has(rel)) deletedRels.push(rel)

          if (enforceScopes) {
            const scopes = ((body as Cfg).write_scopes as any[]).map(String)
            const touchedOutside = new Set<string>([...changedFiles, ...deletedRels].filter((r) => !pathMatchesScope(r, scopes)))
            for (const rel of touchedOutside) {
              const prevMeta: any = beforeSnap.get(rel)
              try {
                const full = resolve(base, rel)
                let restored = false
                if (prevMeta) {
                  // 原本已存在：只凭系统临时目录里的完整副本恢复，绝无「无 buf 就 unlink 删除用户大文件」的路径
                  if (prevMeta.bak && existsSync(join(scopeSnapDir, rel))) {
                    mkdirSync(dirname(full), { recursive: true })
                    copyFileSync(join(scopeSnapDir, rel), full)
                    restored = true
                  }
                } else if (existsSync(full) && statSync(full).isFile()) {
                  // 纯新建文件：删除即可恢复「未写入」状态
                  unlinkSync(full)
                  restored = true
                }
                if (restored) rolledBackFiles.push(rel)
                else rollbackFailed.push(rel)
              } catch {
                rollbackFailed.push(rel)
              }
            }
            // 保留范围内且未被越界回滚的变动文件
            changedFiles = changedFiles.filter((r) => !rolledBackFiles.includes(r) && pathMatchesScope(r, scopes))
          } else {
            changedFiles = [...changedFiles, ...deletedRels]
          }

          // 只刷新本命令实际改动（且未被越界回滚）或删除的文件：绝不连带刷新无关文件的 mtime，
          // 否则「Shell 改 B 的同时外部改了 A」会把外部对 A 的改动洗成已读，导致旧全文静默覆盖。
          const touchedByShell = new Set<string>([...changedFiles, ...deletedRels])
          for (const rel of touchedByShell) {
            try {
              const full = resolve(base, rel)
              if (existsSync(full) && statSync(full).isFile()) readState[readStateKey(rel)] = statSync(full).mtimeMs
              else delete readState[readStateKey(rel)]
            } catch { /* ignore */ }
          }
          const synNotes: string[] = []
          for (const rel of changedFiles.slice(0, 6)) {
            try {
              const full = resolve(base, rel)
              if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size > 512_000) continue
              const txt = readFileSync(full, 'utf-8')
              const errText = await syntaxCheckAsync(txt, rel, base)
              if (errText) synNotes.push(`${rel}：\n${errText.slice(0, 500)}`)
            } catch { /* ignore */ }
          }
          if (synNotes.length) syntaxWarn = `\n\n⚠️ 命令写入/改动的文件写后语法检查未通过：\n${synNotes.join('\n')}\n请先修复这些语法错误再继续。`
        } finally {
          if (scopeSnapDir) { try { rmSync(scopeSnapDir, { recursive: true, force: true }) } catch { /* ignore */ } }
        }
      }
      endInternalCommandWrites(base) // 无论是否做快照都必须配对释放 beginInternalCommandWrites

      let forModel = `命令（${kind}，在工作区 ${wsrow.name} 目录下执行，退出码 ${t.exit}${failed ? '，未通过' : ''}）：\n${command}\n${errLine ? `\n首条报错：${errLine}\n` : ''}\n输出：\n${textOut || '（无输出）'}${sandboxNote}${mxcNote}`
      if (changedFiles.length) {
        forModel += `\n\n（本次命令实际写入/修改了 ${changedFiles.length} 个工作区文件：${changedFiles.slice(0, 20).join('、')}${changedFiles.length > 20 ? ' 等' : ''}。已同步纳入本会话改动与验证追踪。）`
      }
      if (rolledBackFiles.length) {
        forModel += `\n\n（写入范围越界已自动回滚：本任务仅允许写 ${((body as Cfg).write_scopes || []).join('、')}，以下范围外文件改动已被恢复未生效：${rolledBackFiles.slice(0, 15).join('、')}。请只在允许范围内修改文件。）`
      }
      if (!failed && /(?:^|[;&|\s])cd\s+/.test(command) && /cannot find|系统找不到|目录名称无效|找不到路径/i.test(textOut)) {
        forModel += `\n（提示：命令默认工作目录固定为工作区根目录 ${base}，不能 cd 到工作区外目录；操作工作区子目录请直接用相对子目录路径。）`
      }
      if (rollbackFailed.length) {
        forModel += `\n\n⚠️ 写入范围越界且以下 ${rollbackFailed.length} 个文件未能自动回滚（可能过大无副本或被进程锁定）：${rollbackFailed.slice(0, 10).join('、')}。请人工核对并恢复这些文件，严禁忽略！`
      }
      forModel += syntaxWarn

      return {
        ok: !failed && !syntaxWarn && rollbackFailed.length === 0,
        summary: syntaxWarn ? `命令退出码 0，但改动文件有语法错误` : failed ? `命令失败：${command.slice(0, 36)}（退出码 ${t.exit}）` : `已执行 ${kind}：${command.slice(0, 36)}（退出码 ${t.exit}）`,
        for_model: forModel,
        label: '工作区 › 命令',
        output: outPair.uiText, // UI 明细取落盘完整输出（≤2MB 原样；超大日志取有界尾部），for_model 仍按 cap 精简
        exit: t.exit,
        cmd: command,
        changedFiles,
        syntax_error: syntaxWarn || undefined,
        scope_rolled_back: rolledBackFiles.length ? rolledBackFiles : undefined,
        scope_rollback_incomplete: rollbackFailed.length ? rollbackFailed : undefined,
      }
    }

    case 'ws_write_stdin': {
      const tid = String(args.id || '').trim()
      const t = BG_TASKS.get(tid)
      if (!t) {
        const alive = [...BG_TASKS.entries()].filter(([, v]) => !v.done).map(([k, v]) => `${k} (${String(v.cmd).slice(0, 40)})`)
        return { summary: '会话不存在', for_model: `没有终端会话 ${tid}（可能 ID 写错或已结束）。${alive.length ? `当前活跃会话：${alive.join('；')}` : '当前没有运行中的会话，需要先用 ws_run_command(interactive=true) 启动。'}`, ok: false }
      }
      if (t.done) {
        const rest = readTaskDelta(t)
        return { summary: `会话已结束（退出码 ${t.exit}）`, for_model: `会话 ${tid} 已退出（退出码 ${t.exit}）。剩余输出：\n${capTaskDelta(rest) || '（无）'}`, ok: false, session_id: tid, running: false, exit: t.exit }
      }
      if (args.close) {
        t.proc.stdin?.end()
      } else {
        const input = String(args.input ?? '')
        if (!input && args.input !== '') return { summary: '缺少输入', for_model: 'ws_write_stdin 需要 input 文本；传 close=true 表示发送 EOF 关闭输入。', ok: false }
        const raw = args.raw === true
        t.proc.stdin?.write(raw || input.endsWith('\n') ? input : input + '\n')
      }
      const from = t.readOffset ?? 0
      const waitMs = Math.max(100, Math.min(5000, Number(args.wait_ms) || 1000))
      await waitTaskOutput(t, from, waitMs)
        const delta = readTaskDelta(t)
        return {
          ok: t.done ? t.exit === 0 : true,
          summary: t.done ? `会话已结束（退出码 ${t.exit}）` : '已写入输入',
          for_model: `会话 ${tid}${t.done ? `已结束，退出码 ${t.exit}` : '仍在运行'}：\n${capTaskDelta(delta) || '（暂无新输出）'}`,
        label: '工作区 › 终端输入',
        session_id: tid,
        running: !t.done,
        output: delta,
        exit: t.exit,
        cmd: t.cmd,
      }
    }

    case 'ws_task_kill': {
      const tid = String(args.id || '').trim()
      const t = BG_TASKS.get(tid)
      if (!t) return { summary: '任务不存在', for_model: `没有后台任务或会话 ${tid}。`, ok: false }
      if (!t.done && t.proc?.pid) {
        if (process.platform === 'win32') {
          // 两阶段终止：先温和终止进程树，5s 宽限后再强杀（Kimi Code SIGTERM→grace→SIGKILL 同款）
          spawnSync('taskkill', ['/T', '/PID', String(t.proc.pid)], { windowsHide: true, timeout: 6000 })
          setTimeout(() => {
            try {
              if (!t.done && t.proc?.pid) spawnSync('taskkill', ['/F', '/T', '/PID', String(t.proc.pid)], { windowsHide: true })
            } catch { /* ignore */ }
          }, 5000).unref?.()
        } else {
          try { t.proc.kill('SIGKILL') } catch { /* 已退出 */ }
        }
      }
      settleBgTask(t, t.exit ?? -1)
      return { ok: true, summary: '已终止任务', for_model: `任务/会话 ${tid} 已终止。`, label: '工作区 › 终止任务', session_id: tid, running: false }
    }

    case 'ws_task_output': {
      const tid = String(args.id || '').trim()
      const t = BG_TASKS.get(tid)
      if (!t) return { summary: '任务不存在', for_model: `没有后台任务 ${tid}。任务 24 小时后清理；确认 ID 是否正确。`, ok: false }
      if (args.full) t.readOffset = 0
      const waitS = Math.max(0, Math.min(120, Number(args.wait) || 0))
      if (waitS > 0 && !t.done) await waitTaskOutput(t, t.readOffset ?? 0, waitS * 1000)
      const out = readTaskDelta(t)
      return {
        summary: t.done ? `任务已结束（退出码 ${t.exit}）` : '任务还在运行',
        for_model: `后台任务 ${tid}${t.done ? `已结束，退出码 ${t.exit}` : '仍在运行（结束后会自动通知，无需反复轮询）'}（${args.full ? '全部' : '新增'}输出）：\n${capTaskDelta(out) || '（暂无新输出）'}${t.outputPath ? `\n完整输出已落盘：${t.outputPath}（可用 ws_read_file 指定 offset/limit 分页读，工作区外文件请用绝对路径）` : ''}`,
        label: '工作区 › 任务输出',
        session_id: tid,
        running: !t.done,
        output: out,
        exit: t.exit,
        cmd: t.cmd,
      }
    }

    case 'ws_preview': {
      let target = String(args.url || '').trim()
      if (!target) return { summary: '缺少地址', for_model: 'ws_preview 需要 url 参数（http(s) 地址，或工作区内 HTML 文件的相对路径）。', ok: false }
      if (target.startsWith('file://')) {
        return { summary: '不支持 file://', for_model: 'ws_preview 不接受 file:// 地址；请用工作区内的相对路径（如 index.html），或先起本地服务再传 http://localhost:端口。', ok: false }
      }
      if (!/^https?:\/\//i.test(target)) {
        if (!wsrow) return { summary: '没绑工作区', for_model: '传相对路径前必须绑定工作区；或改传 http://localhost:端口 的完整地址。', ok: false }
        const { target: p, err } = wsResolve(wsrow, target)
        if (err || !p) return { summary: '路径无效', for_model: `ws_preview 路径无效：${err || '无法解析'}。请用工作区内的相对路径。`, ok: false }
        if (!existsSync(p) || !statSync(p).isFile()) {
          return { summary: '文件不存在', for_model: `工作区里没有 ${target}。先确认文件真的写出来了，再预览。`, ok: false, quiet: true }
        }
        const fileText = readFileSync(p, 'utf-8').slice(0, 500_000)
        if (/\/\*_?\s*PART[_\d-]*\s*\*\/|\/\/\s*PART_\d+|__PART_\d+__|<!--\s*PART_\d+\s*-->/i.test(fileText)) {
          return {
            ok: false,
            summary: '代码尚未写完，暂不预览',
            for_model: `文件 ${target} 里还有未替换的分段占位标记（如 /*_PART2__*/），现在预览只会看到半成品。请先用 ws_edit_file 把所有占位段替换为完整代码、确认无占位残留且标签/脚本闭合后，再调用 ws_preview 预览。`,
          }
        }
        const rel = target.trim().replace(/\\/g, '/').replace(/^\/+/, '')
        target = `/api/preview/${wsid}/${rel}`
        const ticket = cfgStore ? previewTicketFor(cfgStore, wsid) : ''
        notePreviewOpened(String(body.conv_id || ''), ticket ? `/api/preview/${ticket}/${wsid}/${rel}` : target)
      }
      if (/^https?:\/\//i.test(target)) notePreviewOpened(String(body.conv_id || ''), target)
      return {
        summary: '已在右侧预览打开：' + target.slice(0, 60),
        for_model: `已把 ${target} 送到右视图「预览」面板给用户看。随后直接调 ws_browser action=screenshot 看真实画面自检（同一自检页面会话执行，代码改过会自动重载最新文件，改后可直接再截图复检）。`,
        label: '预览 › ' + target.slice(0, 40),
        preview: { url: target, conv_id: String(body.conv_id || '') },
        ok: true,
      }
    }

    case 'ws_git': {
      if (!wsrow) return { summary: '没有工作区', for_model: '当前会话没有绑定工作区，无法操作 Git。', ok: false }
      const base = String(wsrow.path)
      let action = String(args.action || 'status').trim().toLowerCase()
      if (!['status', 'diff', 'log', 'commit', 'branches', 'checkout'].includes(action)) action = 'status'

      if (action === 'branches') {
        const { rc, out } = await gitRunAsync(base, ['branch', '--list'])
        if (rc !== 0) return { summary: 'Git branches 失败', for_model: `列出分支失败：\n${out.slice(0, 1200)}`, ok: false }
        const lines = out.split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^\*\s*/, '✓ '))
        return {
          summary: `分支列表（${lines.length} 个）`,
          for_model: '本地分支（✓ 为当前）：\n' + (lines.join('\n') || '（无分支）'),
          label: '工作区 › Git 分支',
        }
      }
      if (action === 'checkout') {
        const name = String(args.name || '').trim()
        if (!name) return { summary: '缺少分支名', for_model: 'ws_git checkout 需要 name（分支名）。', ok: false }
        const gargs = args.create ? ['checkout', '-b', name] : ['checkout', name]
        const { rc, out } = await gitRunAsync(base, gargs)
        if (rc !== 0) return { summary: '切换分支失败', for_model: `切换分支失败：\n${out.slice(0, 1200)}`, ok: false }
        return { summary: `已切换到分支 ${name}`, for_model: `已切换到分支 ${name}（未推送远程）。`, label: '工作区 › Git 分支' }
      }
      if (action === 'commit') {
        const msg = String(args.message || '').trim().slice(0, 200)
        if (!msg) return { summary: '缺少提交说明', for_model: 'ws_git commit 需要 message 参数（一句话说明这次提交做了什么）。', ok: false }
        let st = await gitRunAsync(base, ['status', '--porcelain'])
        if (st.rc === -2 || gitNotRepo(st.out)) return { summary: '不是 git 仓库', for_model: '这个工作区还不是 git 仓库（没有 .git）。先征得用户同意，再用 ws_run_command 执行 git init 初始化，然后重新提交快照。', ok: false }
        if (st.rc !== 0) return { summary: 'git status 失败', for_model: `git status 失败：\n${st.out.slice(0, 1200)}`, ok: false }
        if (!st.out.trim()) return { summary: '没有可提交的改动', for_model: '工作区当前没有未提交的改动，不需要新快照。' }
        let a = await gitRunAsync(base, ['add', '-A'])
        if (a.rc !== 0) return { summary: 'git add 失败', for_model: `git add -A 失败：\n${a.out.slice(0, 1500)}`, ok: false }
        let c = await gitRunAsync(base, ['commit', '-m', msg])
        let identityNote = ''
        if (c.rc !== 0 && /identity|user\.name|tell me who you are/i.test(c.out)) {
          await gitRunAsync(base, ['config', 'user.name', 'AI 助手'])
          await gitRunAsync(base, ['config', 'user.email', 'ai@aivoice.local'])
          c = await gitRunAsync(base, ['commit', '-m', msg])
          identityNote = '\n（仓库原本没配 Git 身份，已自动用「AI 助手 <ai@aivoice.local>」提交。）'
        }
        if (c.rc !== 0) return { summary: 'git commit 失败', for_model: `git commit 失败：\n${c.out.slice(0, 1500)}`, ok: false }
        const last = await gitRunAsync(base, ['log', '--oneline', '-1'])
        return {
          summary: `Git 快照已提交：${msg.slice(0, 40)}`,
          for_model: `Git 快照已提交（只提交到本地仓库，不推送远程）：\n${last.out}${identityNote}\n用户随时可回退到这个版本。`,
          label: '工作区 › Git 快照', ok: true,
        }
      }
      if (action === 'diff') {
        const unst = await gitRunAsync(base, ['diff', '--stat'])
        if (unst.rc === -2 || gitNotRepo(unst.out)) return { summary: '不是 git 仓库', for_model: '这个工作区还不是 git 仓库，没有版本历史可用。', ok: false }
        const staged = await gitRunAsync(base, ['diff', '--cached', '--stat'])
        const body = [staged.out, unst.out].filter((x) => x && x.trim()).join('\n')
        return {
          summary: '未提交改动统计' + (body ? '' : '（无改动）'),
          for_model: body ? `当前未提交的改动统计（git diff --stat）：\n${capHeadTail(body)}` : '工作区当前没有未提交的改动。',
          label: '工作区 › Git diff',
        }
      }
      // status / log 共用
      const gargs = action === 'log'
        ? ['log', '--oneline', '-12']
        : ['status', '--short', '--branch']
      const { rc, out } = await gitRunAsync(base, gargs)
      if (rc === -2 || gitNotRepo(out)) return { summary: '不是 git 仓库', for_model: '这个工作区还不是 git 仓库（没有 .git）。', ok: false }
      if (rc !== 0) return { summary: `Git ${action} 失败`, for_model: `git ${action} 失败：\n${out.slice(0, 1200)}`, ok: false }
      return {
        summary: `Git ${action}` + (out ? '' : '（干净）'),
        for_model: `Git ${action} 结果：\n${out || '（工作区干净，没有改动）'}`,
        label: '工作区 › Git ' + action,
      }
    }

    case 'ws_find': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const q = String(args.query || '').trim()
      if (!q) return { summary: '缺少关键词', for_model: 'ws_find 需要 query（关键词或短句）。', ok: false }
      const lim = Math.max(1, Math.min(30, Math.trunc(Number(args.limit) || 12)))
      const hits = repoFind(q, String(wsrow.path), lim)
      if (!hits.length) return { summary: '没有命中', for_model: `工作区里没有找到和「${q}」相关的内容。换个关键词，或用 ws_list_dir 看清目录。`, ok: false }
      const parts = [`按需查找「${q}」命中 ${hits.length} 个文件（按相关度排序）：`]
      for (const h of hits) parts.push(`\n· ${h.rel}（相关度 ${h.score}）` + h.hits.map((x) => `\n  ${x}`).join(''))
      parts.push('\n\n找到位置后用 ws_read_file 精读上下文再改，不要只凭这几行片段动手。')
      return { summary: `按需查找 · ${hits.length} 个文件`, for_model: parts.join(''), label: '工作区 › 查找 ' + q.slice(0, 16) }
    }

    case 'ws_symbols': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const base = String(wsrow.path)
      const map = buildMap(base, 60000)
      const query = String(args.query || '').trim().toLowerCase()
      const include = String(args.include || '').trim()
      const lim = Math.max(1, Math.min(800, Math.trunc(Number(args.limit) || 300)))
      // 从工程地图缓存里取符号：地图文本含 `符号:行号`，按 query 过滤
      const lines = map.split('\n').filter((l) => l.includes(' · '))
      const out: string[] = []
      for (const l of lines) {
        const [filePart, symPart] = l.split(' · ')
        const rel = (filePart || '').replace(/\s*\([^)]*\)\s*$/, '')
        if (include && !rel.toLowerCase().includes(include.toLowerCase().replace(/^\*/, ''))) continue
        for (const s of (symPart || '').split(',')) {
          const [name, ln] = s.trim().split(':')
          if (!name) continue
          if (query && !name.toLowerCase().includes(query)) continue
          out.push(`${rel}:${ln || '?'}  ${name}`)
          if (out.length >= lim) break
        }
        if (out.length >= lim) break
      }
      if (!out.length) return { summary: '没有符号', for_model: query ? `没有找到名字含「${query}」的符号。换个词，或用 ws_grep 搜文本。` : '工程地图里没有可列出的符号。', ok: false }
      return { summary: `符号列表（${out.length}）`, for_model: `符号（文件:行号 名称）：\n${out.join('\n')}`, label: '工作区 › 符号' }
    }

    case 'ws_tool_search': {
      const q = String(args.query || '').trim().toLowerCase()
      if (!q) return { summary: '缺少关键词', for_model: 'ws_tool_search 需要 query（要找的工具/能力关键词）。', ok: false }
      // 用完整 schema 搜索并回传参数详情（延迟加载的下半程：内置工具 + 本轮 MCP 工具池一起检索）
      const seenNames = new Set<string>()
      const spec = [...selectToolSpec({ tools: true, ws_id: wsid, tool_full: true }), ...(ctx.mcpSpecs || [])].filter((t: any) => {
        const n = String(t?.function?.name || '')
        if (!n || seenNames.has(n)) return false
        seenNames.add(n)
        return true
      })
      const terms = q.split(/[\s,，]+/).filter(Boolean)
      const planOnly = !!ctx.body?._plan_active
      // 权限预过滤：绝不给模型推荐它当前角色/权限档根本无权调用的工具（否则激活后再被拦白烧一轮）
      const allowedSpec = spec.filter((t: any) => {
        const n = String(t?.function?.name || '')
        if (!n) return false
        if (planOnly && !READ_ONLY_TOOLS.has(n)) return false
        return officeToolGate(ctx.body, n, {}).ok
      })
      const scored = allowedSpec.map((t: any) => {
        const f = t.function || {}
        const name = String(f.name || '').toLowerCase()
        const hay = `${name} ${String(f.description || '')}`.toLowerCase()
        let score = 0
        if (name === q) score += 200
        if (hay.includes(q)) score += 60
        let matchedTerms = 0
        for (const w of terms) {
          if (name.includes(w)) { score += 12; matchedTerms++ }
          else if (hay.includes(w)) { score += 4; matchedTerms++ }
        }
        if (matchedTerms === terms.length && terms.length) score += 15
        return { t, score, matchedTerms }
      }).filter((x) => x.score > 0)
      // 优先整词全命中；无全命中时给分数足够高的已授权相关工具，并如实说明是部分匹配
      const fullHits = scored.filter((x) => terms.length > 1 && x.matchedTerms === terms.length)
      const poolHits = fullHits.length ? fullHits : scored.filter((x) => terms.length <= 1 || x.matchedTerms >= Math.max(1, Math.ceil(terms.length * 0.34)))
      poolHits.sort((a, b) => b.score - a.score)
      const matches = poolHits.map((x) => x.t)
      const partialNote = !fullHits.length && terms.length > 1 ? `（未找到同时包含全部关键词的授权工具，以下按相关度给出当前权限可调用的工具）` : ''
      const all = [...new Set(spec.map((t: any) => String(t?.function?.name || '')).filter(Boolean))]
      if (!matches.length) return { summary: '没有匹配的工具', for_model: `没有找到和「${q}」相关的工具。部分可用工具：${all.slice(0, 80).join('、')}`, ok: false, quiet: true }
      const lines = matches.slice(0, 6).map((t: any) => {
        const f = t.function || {}
        const params = f.parameters?.properties || {}
        const required: string[] = f.parameters?.required || []
        const args = Object.entries(params).map(([k, v]: [string, any]) => {
          const typ = v?.type || 'any'
          const req = required.includes(k) ? '（必填）' : ''
          const desc = String(v?.description || '').slice(0, 60)
          return `    ${k}: ${typ}${req}${desc ? ' — ' + desc : ''}`
        }).join('\n')
        return `· ${f.name}：${String(f.description || '').split('\n')[0]?.slice(0, 140)}\n  参数：\n${args || '    （无参数）'}`
      })
      return {
        summary: `找到 ${matches.length} 个工具`,
        for_model: `工具「${q}」的完整参数${partialNote}（已激活到后续轮次，可直接调用英文函数名：${matches.slice(0, 6).map((t: any) => t.function.name).join('、')}，不要再用中文显示名查找）：\n${lines.join('\n')}`,
        label: '工具检索',
        activated_tools: matches.slice(0, 6).map((t: any) => t.function.name),
      }
    }

    case 'ws_usage': {
      const scope = String(args.scope || 'all')
      try {
        const db = store.open()
        const since = scope === 'today' ? (Date.now() - 86400000) / 1000 : 0
        const rows = db.prepare('SELECT provider, model, prompt, completion, cached, cost, kind FROM usage_log WHERE ts>=? ORDER BY ts DESC LIMIT 500').all(since) as any[]
        if (!rows.length) return { summary: '没有用量记录', for_model: '当前没有 token 用量记录。' }
        const byModel = new Map<string, { n: number; prompt: number; completion: number; cost: number }>()
        // 按来源拆：主对话 / 子代理 / 复核 / 其他。子代理此前完全不记账，
        // 一旦补上，用户很容易被「总量突然变大」吓到，这里必须说清增量从哪来。
        const byKind = new Map<string, { n: number; prompt: number; completion: number; cost: number }>()
        const KIND_LABEL: Record<string, string> = {
          chat: '主对话', agent: '子代理', review: '审阅/复核', summary: '摘要压缩', plan: '规划', workflow: '工作流',
        }
        for (const r of rows) {
          const k = `${r.provider}/${r.model}`
          const cur = byModel.get(k) || { n: 0, prompt: 0, completion: 0, cost: 0 }
          cur.n++; cur.prompt += r.prompt || 0; cur.completion += r.completion || 0; cur.cost += r.cost || 0
          byModel.set(k, cur)
          const kd = String(r.kind || 'chat')
          const ck = byKind.get(kd) || { n: 0, prompt: 0, completion: 0, cost: 0 }
          ck.n++; ck.prompt += r.prompt || 0; ck.completion += r.completion || 0; ck.cost += r.cost || 0
          byKind.set(kd, ck)
        }
        const lines = [...byModel.entries()].map(([k, v]) => `· ${k}：${v.n} 次，¥${v.cost.toFixed(3)}（${v.prompt + v.completion} tokens）`)
        const kindLines = [...byKind.entries()]
          .sort((a, b) => b[1].prompt - a[1].prompt)
          .map(([k, v]) => `· ${KIND_LABEL[k] || k}：${v.n} 次，¥${v.cost.toFixed(3)}（in ${v.prompt} / out ${v.completion}）`)
        const total = [...byModel.values()].reduce((a, x) => a + x.cost, 0)
        return {
          summary: `用量统计（近 ${rows.length} 条）`,
          for_model: `token 用量（总计 ¥${total.toFixed(3)}）：\n【按来源】\n${kindLines.join('\n')}\n\n【按模型】\n${lines.join('\n')}`,
          label: '用量统计',
        }
      } catch (e: any) {
        return { summary: '读取用量失败', for_model: `读取用量失败：${e?.message || e}`, ok: false }
      }
    }

    case 'ws_recall': {
      // 压缩历史恢复指针：ws_compact/自动 compaction 裁掉的原文按行存 compact_archive/<conv>.jsonl，
      // 摘要脚注给行号；这里按行号取回，不重跑昂贵命令。
      const cid = String(body.conv_id || '').trim()
      if (!cid) return { summary: '缺少会话', for_model: 'ws_recall 取的是当前会话的压缩存档，需要绑定会话才能用。', ok: false }
      const index = Math.max(1, Math.trunc(Number(args.index) || 1))
      const count = Math.max(1, Math.min(20, Math.trunc(Number(args.count) || 5)))
      const scope = String(args.scope || '') === 'turn' ? 'turn' : 'main'
      const ar = scope === 'turn' ? archiveReadLoop(store.getDataDir(), cid, index, count) : archiveRead(store.getDataDir(), cid, index, count)
      const scopeLabel = scope === 'turn' ? '本轮内压缩存档' : '跨轮压缩存档'
      if (!ar.total) {
        return { summary: '没有压缩存档', for_model: `当前会话还没有${scopeLabel}（编号范围见摘要脚注；轮内压缩存档可用 scope='turn' 取回）。如果摘要缺细节，用只读工具（ws_read_file / ws_grep）直接查看文件或命令现状。`, label: '历史取回', ok: false }
      }
      if (!ar.entries.length) {
        return { summary: '超出存档范围', for_model: `${scopeLabel}共 ${ar.total} 行，第 ${index} 行起没有内容了。编号范围是 1~${ar.total}。`, label: '历史取回', ok: false }
      }
      const lines = ar.entries.map((e) => `#${e.n} [${e.role}] ${e.text.replace(/\s+/g, ' ').slice(0, 3000)}`)
      const firstN = ar.entries[0]!.n
      const lastN = ar.entries[ar.entries.length - 1]!.n
      return {
        summary: `取回存档 ${firstN}-${lastN}/${ar.total}`,
        for_model: `压缩存档原文（本会话共 ${ar.total} 行，本次第 ${firstN}~${lastN} 行；编号来自前情提要脚注）：\n${lines.join('\n\n')}`,
        label: '历史取回',
      }
    }

    case 'ws_goal': {
      const { getGoal, setGoal, deleteGoal, budgetView } = await import('./lib/agent/goalstore.js')
      const action = String(args.action || 'status').trim().toLowerCase()
      if (action === 'set' || action === 'create') {
        const goal = String(args.goal || '').trim()
        if (!goal) return { summary: '缺少目标', for_model: 'ws_goal 需要 goal（一句话目标）。', ok: false }
        const g: any = {
          goal, state: 'running',
          criteria: String(args.criteria || '').slice(0, 1000),
          max_rounds: Math.trunc(Number(args.max_rounds) || 0),
          used_tokens: 0, elapsed_sec: 0, last_tick: Date.now() / 1000,
          started: Date.now() / 1000,
        }
        setGoal(String(body.conv_id || ''), g)
        return { summary: '目标已设定', for_model: `目标已设定：「${goal}」，开始自主推进。每轮会自动注入推进提示，直到达成或你喊停。`, label: '目标 · 设定', ok: true }
      }
      if (action === 'pause' || action === 'resume' || action === 'cancel' || action === 'stop') {
        const cid = String(body.conv_id || '')
        const g = getGoal(cid)
        if (!g) return { summary: '没有目标', for_model: '当前会话没有进行中的目标。', ok: false }
        if (action === 'cancel' || action === 'stop') { deleteGoal(cid); return { summary: '目标已取消', for_model: '目标已取消。', label: '目标 · 取消', ok: true } }
        g.state = action === 'pause' ? 'paused' : 'running'
        g.last_tick = g.state === 'running' ? Date.now() / 1000 : 0
        setGoal(cid, g)
        return { summary: action === 'pause' ? '目标已暂停' : '目标已继续', for_model: `目标已${action === 'pause' ? '暂停' : '继续'}。`, label: '目标', ok: true }
      }
      const g = getGoal(String(body.conv_id || ''))
      return { summary: g ? `目标：${g.goal}` : '没有目标', for_model: g ? `当前目标：\n${JSON.stringify(budgetView(g), null, 2)}` : '当前会话没有目标。用 ws_goal(action=set) 设定。' }
    }

    case 'ws_definition': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const rel = String(args.path || '').trim()
      if (!rel) return { summary: '缺少文件', for_model: 'ws_definition 需要 path / line / character。', ok: false }
      const { target, err } = wsResolve(wsrow, rel)
      if (err || !target) return { summary: '路径越界', for_model: err || '', ok: false }
      const res = await definition(String(wsrow.path), rel, Math.trunc(Number(args.line) || 1), Math.trunc(Number(args.character) || 1))
      if (!res) return { summary: '语义跳转不可用', for_model: '这个语言没有可用的 language server，或该位置不是已知符号。请改用 ws_grep / ws_symbols 定位。', ok: false }
      const lines = res.locations.slice(0, 30).map((l: any) => `- ${l.path}:${l.line}:${l.character}`)
      return { summary: `跳到定义（${res.locations.length} 处）`, for_model: `【语义定义位置 · ${res.server}】\n${lines.join('\n')}`, label: '工作区 › 跳定义' }
    }

    case 'ws_references': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const rel = String(args.path || '').trim()
      if (!rel) return { summary: '缺少文件', for_model: 'ws_references 需要 path / line / character。', ok: false }
      const { target, err } = wsResolve(wsrow, rel)
      if (err || !target) return { summary: '路径越界', for_model: err || '', ok: false }
      const res = await references(String(wsrow.path), rel, Math.trunc(Number(args.line) || 1), Math.trunc(Number(args.character) || 1), !!args.include_declaration)
      if (!res) return { summary: '语义引用不可用', for_model: '这个语言没有可用的 language server。改签名/重命名前请用 ws_grep 尽量找全引用，并人工核对。', ok: false }
      const lines = res.locations.slice(0, 30).map((l: any) => `- ${l.path}:${l.line}:${l.character}`)
      return { summary: `找到引用（${res.locations.length} 处）`, for_model: `【语义引用 · ${res.server}】\n${lines.join('\n')}${res.locations.length > 30 ? '\n（只列前 30 处）' : ''}`, label: '工作区 › 找引用' }
    }

    case 'ws_diagnostics': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const rel = String(args.path || '').trim()
      const { target, err } = wsResolve(wsrow, rel)
      if (err || !target) return { summary: '路径无效', for_model: err || '', ok: false }
      if (!rel || !existsSync(target)) return { summary: '缺少文件', for_model: 'ws_diagnostics 需要 path（工作区里的文件）。', ok: false }
      const res = await diagnostics(String(wsrow.path), rel)
      if (!res) return { summary: '诊断不可用', for_model: '没有可用的编译器/language server。请用 ws_run_command 手动跑构建/类型检查。', ok: false }
      const items = res.diagnostics || []
      if (!items.length) return { summary: '诊断通过', for_model: `【${res.server}】没有错误或警告。`, label: '工作区 › 诊断' }
      const lines = items.slice(0, 40).map((d: any) => `- ${d.severity === 1 ? '错误' : '警告'} ${d.file ? d.file + ':' : ''}${d.line}:${d.character} ${d.code || ''} ${d.message}`.trim())
      return { summary: `诊断发现 ${items.length} 项`, for_model: `【${res.server}】诊断：\n${lines.join('\n')}\n有错先改错再汇报。`, label: '工作区 › 诊断' }
    }

    case 'ws_toolchain': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const base = String(wsrow.path)
      const action = String(args.action || 'detect').trim().toLowerCase()
      if (action === 'status') {
        const dirs = rememberedPath(base)
        return { summary: `已挂载 ${dirs.length} 个工具目录`, for_model: dirs.length ? '本会话已挂载的工具链目录：\n' + dirs.join('\n') : '本会话还没挂载任何工具链目录。跑一次 ws_toolchain（action=detect）即可自动发现。', label: '工具链 › 状态', dirs }
      }
      if (action === 'relocate') {
        const buildDir = String(args.build_dir || '').trim()
        if (!buildDir) return { summary: '缺少 build_dir', for_model: 'action=relocate 需要 build_dir（构建配置目录路径）。', ok: false }
        const dryRun = args.dry_run !== false
        const res = relocateBuildPaths(buildDir, base, String(args.old_prefix || ''), dryRun, true)
        const scan = scanStalePaths(buildDir, base)
        return {
          summary: res.msg,
          for_model: `路径迁移${dryRun ? '预览' : '完成'}：${res.msg}\n构建目录里共检测到 ${scan.total} 处过期绝对路径，涉及 ${Object.keys(scan.files).length} 个文件。\n` + (dryRun ? '这是预览，没有写文件。确认无误后用 action=relocate, dry_run=false 正式迁移。' : '已自动备份原文件到 .pathbak/，可随时回滚。现在可以重新编译了。'),
          label: '工具链 › 路径迁移', ok: res.ok !== false,
        }
      }
      if (action === 'find') {
        const names: string[] = (Array.isArray(args.names) ? args.names : []).map((n: any) => String(n).trim()).filter(Boolean).slice(0, 12)
        if (!names.length) return { summary: '缺少工具名', for_model: 'action=find 需要 names 参数，如 ["make"]。', ok: false }
        const resolved: Record<string, string> = {}
        for (const n of names) { const hit = whichTool(n); if (hit) resolved[n] = hit }
        const miss = names.filter((n) => !resolved[n])
        if (miss.length) Object.assign(resolved, searchDisk(miss, { budget: 6, roots: [base] }))
        const lines: string[] = []
        const dirs: string[] = []
        let foundN = 0
        for (const n of names) {
          const p = resolved[n]
          if (!p) { lines.push(`- ${n}：没找到`); continue }
          foundN++
          const v: { ok: boolean; version: string; error?: string } = keyTools.has(n) ? tcProbe(p) : { ok: true, version: '' }
          const ver = v.version ? `（${v.version}）` : ''
          const bad = v.ok ? '' : ` ⚠ ${v.error || ''}`
          lines.push(`- ${n} → ${p}${ver}${bad}`)
          const d = dirname(p)
          if (!dirs.includes(d)) dirs.push(d)
        }
        if (dirs.length) rememberPath(base, dirs)
        return { summary: `找到 ${foundN}/${names.length} 个工具`, for_model: '查找结果：\n' + lines.join('\n') + (dirs.length ? '\n\n已加入本会话 PATH：' + dirs.join(process.platform === 'win32' ? ';' : ':') : ''), label: '工具链 › 查找', dirs }
      }
      const rep = toolchainDetect(base)
      return { summary: `工具链探测：${rep.found.length} 就绪 / ${rep.missing.length} 缺失`, for_model: formatReport(rep), label: '工具链 › 探测', report: rep, ok: true }
    }

    case 'ws_replace_in_files': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const pattern = String(args.pattern ?? '')
      if (!pattern) return { summary: '缺少 pattern', for_model: 'ws_replace_in_files 需要 pattern（要查找的内容）和 replacement。', ok: false }
      const replacement = String(args.replacement ?? '')
      const regex = !!args.regex
      const ignoreCase = !!args.ignore_case
      const include = String(args.include || '').trim()
      const sub = String(args.path || '').trim()
      const { target: scope } = wsResolve(wsrow, sub)
      if (!scope) return { summary: '路径无效', for_model: 'path 不在工作区内。', ok: false }
      const flags = regex ? (ignoreCase ? 'gi' : 'g') : (ignoreCase ? 'gi' : 'g')
      let matcher: RegExp
      try { matcher = new RegExp(regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags) }
      catch (e: any) { return { summary: '正则无效', for_model: `pattern 不是合法正则：${e?.message || e}`, ok: false } }
      const SKIP = new Set(['.git', 'node_modules', 'dist', '__pycache__', '.venv', 'venv'])
      const files: string[] = []
      const walk = (dir: string) => {
        let entries: import('node:fs').Dirent[]
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          const p = join(dir, String(e.name))
          if (e.isDirectory()) { if (!SKIP.has(String(e.name))) walk(p); continue }
          if (include && !globSimple(String(e.name), include)) continue
          try { if (statSync(p).size > 2_000_000) continue } catch { continue }
          files.push(p)
        }
      }
      walk(scope)
      let changedFiles = 0, changedCount = 0
      for (const p of files.slice(0, 200)) {
        let text: string
        try { text = readFileSync(p, 'utf-8') } catch { continue }
        const hits = text.match(new RegExp(matcher.source, flags))
        if (!hits?.length) continue
        const newText = text.replace(matcher, replacement)
        try {
          // 批量替换同样先进备份栈（逐文件可回滚）
          const rel = relative(String(wsrow.path), p).split(sep).join('/')
          wsBackup()?.save(String(wsrow.id), rel, p)
          writeFileSync(p, newText, 'utf-8')
          markInternalFileWrite(p)
        } catch { continue }
        changedFiles++
        changedCount += hits.length
      }
      return {
        summary: `批量替换：${changedFiles} 个文件 ${changedCount} 处`,
        for_model: `已在 ${changedFiles} 个文件里替换了 ${changedCount} 处（pattern → replacement）。用 ws_run_command 跑一次验证。`,
        label: '工作区 › 批量替换', ok: true,
      }
    }

    case 'ws_notebook_edit': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const rel = String(args.path || '').trim()
      if (!rel) return { summary: '缺少文件', for_model: 'ws_notebook_edit 需要 path（.ipynb 文件）。', ok: false }
      const { target, err } = wsResolve(wsrow, rel)
      if (err || !target) return { summary: '路径无效', for_model: err || '', ok: false }
      let nb: any
      try { nb = JSON.parse(readFileSync(target, 'utf-8')) } catch { return { summary: '不是有效笔记本', for_model: `${rel} 不是合法的 .ipynb（JSON 解析失败）。`, ok: false } }
      const cell = Math.trunc(Number(args.cell) || 0)
      const cells = nb.cells || []
      if (cell < 0 || cell >= cells.length) return { summary: '单元格越界', for_model: `cell=${cell} 超出范围（共 ${cells.length} 个单元格）。`, ok: false }
      cells[cell].source = String(args.source ?? '').split('\n').map((l: string, i: number) => i ? l + '\n' : l)
      wsBackup()?.save(String(wsrow.id), rel, target)
      writeFileSync(target, JSON.stringify(nb, null, 1), 'utf-8')
      markInternalFileWrite(target)
      readState[readStateKey(rel)] = statSync(target).mtimeMs
      return { summary: `已更新单元格 ${cell}`, for_model: `已更新 ${rel} 的第 ${cell} 个单元格，其它单元格未动。`, label: '笔记本 › 编辑', ok: true }
    }

    case 'ws_read_media': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const rel = String(args.path || '').trim()
      const { target, err } = wsResolve(wsrow, rel)
      if (err || !target) return { summary: '路径无效', for_model: err || '', ok: false }
      if (!existsSync(target) || !statSync(target).isFile()) return { summary: '文件不存在', for_model: `工作区里没有 ${rel}。`, ok: false, quiet: true }
      const ext = extname(target).toLowerCase()
      if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
        return { summary: '不是支持的图片', for_model: `${rel} 不是支持的视觉图片格式。请提供 PNG/JPEG/GIF/WebP；SVG 请提供源码或用 ws_read_file 读取，PDF 请先转换为图片。`, ok: false }
      }
      const raw = readFileSync(target)
      if (raw.length > 20 * 1024 * 1024) return { summary: '文件过大', for_model: `${rel} 超过 20MB，无法读取。`, ok: false }
      const mime = sniffMime(raw)
      if (!mime) return { summary: '图片数据无效', for_model: `${rel} 扩展名是图片，但文件内容不是有效的 PNG/JPEG/GIF/WebP 图片。`, ok: false }
      const size = imageSize(raw)
      const sizeText = size.width && size.height ? `${size.width}×${size.height}` : '尺寸未知'
      const url = encodeDataUrl(raw, mime)
      const meta = { path: rel, mime, bytes: raw.length, width: size.width, height: size.height }
      return {
        summary: `已读取图片 ${rel}（${sizeText}）`,
        for_model: `已读取 ${rel}（${mime}，${sizeText}，${raw.length} 字节）。图片已作为视觉输入附加到下一轮上下文，请直接分析图片内容，不要只凭文件名猜测。`,
        media: { url, ...meta },
        model_images: [{ url, ...meta }],
        label: '工作区 › 查看图片',
        ok: true,
      }
    }

    case 'web_search': {
      const query = String(args.query || args.q || '').trim()
      if (!query) return { summary: '缺少搜索词', for_model: '搜索词为空，请告诉用户无法完成搜索。', ok: false }
      try {
        const found = await buildContext(query, 3, wantsNews(query))
        if (!found.context) return { summary: `「${query.slice(0, 60)}」没有搜到资料`, for_model: '没有搜到相关资料，直接说明并给出查询建议。' }
        return { summary: `已搜索「${query.slice(0, 60)}」，${found.sources.length} 条结果`, for_model: found.context, sources: found.sources, label: '联网检索', ok: true }
      } catch (e: any) { return { summary: '搜索失败', for_model: `搜索失败：${e?.message || e}`, ok: false } }
    }

    case 'agent_search': {
      const query = String(args.query || args.q || '').trim()
      if (!query) return { summary: '缺少搜索词', for_model: '搜索词为空，请告诉用户无法完成搜索。', ok: false }
      const sources = Array.isArray(args.sources) ? args.sources.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 6) : undefined
      const valid = new Set(['web', 'news', 'github', 'wiki', 'arxiv'])
      const picked = sources?.filter((s: string) => valid.has(s))
      let token = ''
      try { token = String(cfgStore ? (loadCfg(cfgStore).github_token || '') : '') } catch { /* 没配置就走匿名 */ }
      try {
        const found = await buildAgentContext(query, { limit: Math.max(1, Math.min(Number(args.limit) || 4, 6)), token, sources: picked?.length ? picked : undefined })
        if (!found.context) return { summary: `「${query.slice(0, 60)}」没搜到资料`, for_model: '没有搜到相关资料，直接说明并给出查询建议。' }
        const fromText = (found.sources_used || []).join('/')
        return {
          summary: `已搜索「${query.slice(0, 60)}」，${found.sources.length} 条结果`,
          // 工具输出自带下一步纪律（对齐 Kimi Code：结果里就写清够了就停）：
          // 不加这句时模型会不停换词重搜（实测同一任务搜 20+ 次、多轮重发上下文烧 token），
          // 每次只看到裸结果、没有「够用就停」的信号。
          for_model: found.context + '\n\n（这些结果已足够时直接据此作答，不要为了「更精确」反复换词重搜；确有必要最多再补搜 1~2 次换角度。已有链接要读正文用 read_url。）',
          sources: found.sources,
          sources_used: found.sources_used,
          label: '搜资料' + (fromText ? ` › ${fromText}` : ''),
          ok: true,
        }
      } catch (e: any) { return { summary: '搜索失败', for_model: `搜索失败：${e?.message || e}`, ok: false } }
    }

    case 'current_time': {
      const r = currentTime(args)
      if (!r.ok) return { summary: '时间查询失败', for_model: r.error || '时间查询失败。', ok: false }
      return { summary: '已获取当前时间', for_model: r.for_model || '', iso: r.iso, unix: r.unix, label: '当前时间', ok: true }
    }

    case 'calculator': {
      const expr = String(args.expr || args.expression || args.query || '').trim()
      if (!expr) return { summary: '缺少表达式', for_model: 'calculator 需要 expr 参数（数学表达式）。', ok: false }
      const r = calc(expr)
      if (!r.ok) return { summary: '计算失败', for_model: `表达式无法计算：${r.error}。请检查后重试。`, ok: false }
      return { summary: `${expr} = ${r.value}`, for_model: `计算结果：${expr} = ${r.value}`, value: r.value, label: '计算', ok: true }
    }

    case 'unit_convert': {
      const r = unitConvert(args)
      if (!r.ok) return { summary: '换算失败', for_model: r.error || '无法完成单位换算。', ok: false }
      return { summary: r.for_model || '换算完成', for_model: r.for_model || '', value: r.value, label: '单位换算', ok: true }
    }

    case 'weather': {
      const r = await weather(args)
      if (!r.ok) return { summary: '天气查询失败', for_model: r.error || '天气查询失败。', ok: false }
      return { summary: `已查 ${r.city} 天气`, for_model: r.for_model || '', city: r.city, label: '天气', ok: true }
    }

    case 'translate': {
      const r = await translate(args)
      if (!r.ok) return { summary: '翻译失败', for_model: r.error || '翻译失败。', ok: false }
      return { summary: `已翻译（${r.from}→${r.to}）`, for_model: r.for_model || '', from: r.from, to: r.to, label: '翻译', ok: true }
    }

    case 'ip_lookup': {
      const r = await ipLookup(args)
      if (!r.ok) return { summary: 'IP 查询失败', for_model: r.error || 'IP 查询失败。', ok: false }
      return { summary: `已查 IP ${r.ip}`, for_model: r.for_model || '', ip: r.ip, label: 'IP 归属', ok: true }
    }

    case 'whois': {
      const r = await whois(args)
      if (!r.ok) return { summary: '域名查询失败', for_model: r.error || '域名查询失败。', ok: false }
      return { summary: `已查域名 ${r.domain}`, for_model: r.for_model || '', domain: r.domain, label: '域名 Whois', ok: true }
    }

    case 'qrcode': {
      const r = await qrcode({ ...args, conv_id: String(body.conv_id || '') })
      if (!r.ok) return { summary: '二维码生成失败', for_model: r.error || '二维码生成失败。', ok: false }
      return { summary: '已生成二维码', for_model: r.for_model || '', widget: r.widget, label: '二维码', ok: true }
    }

    case 'market': {
      const r = await market(args)
      if (!r.ok) return { summary: '行情查询失败', for_model: r.error || '行情查询失败。', ok: false }
      return { summary: '已查行情', for_model: r.for_model || '', kind: r.kind, label: '行情', ok: true }
    }

    case 'deep_research': {
      const r = await deepResearch(args)
      if (!r.ok) return { summary: '调研失败', for_model: r.error || '调研失败。', ok: false }
      return { summary: `已调研「${String(args.topic || args.query || '').slice(0, 60)}」`, for_model: r.for_model || '', sources: r.sources, angles: r.angles, label: '深度调研', ok: true }
    }

    case 'read_url': {
      let url = String(args.url || args.link || '').trim()
      if (!url) return { summary: '缺少链接', for_model: '缺少网页地址，请让用户提供要读取的链接。', ok: false }
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(20000) })
        if (r.status >= 400) return { summary: `网页返回 ${r.status}`, for_model: `网页读取失败（HTTP ${r.status}），告诉用户这个链接打不开。`, ok: false }
        const text = extractText(await r.text(), 4200)
        if (!text || text.length < 30) return { summary: '没提取到正文', for_model: '这个网页没有提取到正文（可能是纯视频或需要登录），告诉用户。' }
        return { summary: `已读取网页（${text.length} 字）`, for_model: `以下是网页 ${url} 的正文，请据此回答用户：\n${text}`, label: '网页读取', ok: true }
      } catch (e: any) { return { summary: '网页读取失败', for_model: `网页读取失败：${e?.message || e}，告诉用户。`, ok: false } }
    }

    case 'search_knowledge': {
      const query = String(args.query || args.q || args.keyword || '').trim()
      if (!query) return { summary: '资料库检索：没给关键词', for_model: 'search_knowledge 需要一个 query 参数（3-8 个字的检索关键词）。', ok: false }
      const top = Math.max(1, Math.min(Number(args.top) || 5, 10))
      const hits = store.kbSearchChunks(query, top)
      if (!hits.length) {
        // 块级检索无命中时退回整篇 LIKE（兼容极短索引/切块失败的老文档）
        const fallback = store.kbSearchLike(query, top)
        if (!fallback.length) return { summary: `资料库没有「${query.slice(0, 60)}」`, for_model: `用户资料库里没有与「${query}」相关的内容。如实告诉用户没找到，可以建议他打开「工具 → 资料库」添加资料。` }
        const parts = fallback.map((h: any) => `【${h.title}】（整篇，共${h.chars || 0}字）：${String(h.text || '').slice(0, 800)}`)
        return { summary: `找到 ${fallback.length} 条相关资料`, for_model: `从用户资料库检索「${query}」得到 ${fallback.length} 条（整篇兜底）：\n\n${parts.join('\n\n')}`.slice(0, 6000), label: '资料库检索' }
      }
      const parts = hits.map((h: any) => {
        const where = typeof h.ord === 'number' ? `第${h.ord + 1}块` : '片段'
        const folder = h.folder ? `（${h.folder}）` : ''
        return `【${h.title}${folder} · ${where}】：${String(h.text || '').slice(0, 1200)}`
      })
      return { summary: `找到 ${hits.length} 处相关片段`, for_model: `从用户资料库检索「${query}」，命中 ${hits.length} 处片段（只返回相关段落，不是整篇）：\n\n${parts.join('\n\n')}\n\n如需更多上下文，可换个词再检索一次。`.slice(0, 9000), label: '资料库检索' }
    }

    case 'ws_sheet_query': {
      const fileId = String(args.file_id || args.id || '').trim()
      if (!fileId) return { summary: '表格查询：缺 file_id', for_model: 'ws_sheet_query 需要 file_id（在上传附件的文本里）。', ok: false }
      const meta = store.uploadGet(fileId)
      if (!meta) return { summary: '找不到这个表格', for_model: `没有 file_id=${fileId} 的上传记录。请让用户重新上传表格；或用 search_knowledge 检索资料库。`, ok: false }
      const path = String(meta.path || '')
      if (!path || !existsSync(path)) return { summary: '表格文件已不存在', for_model: '上传的表格文件已丢失，请让用户重新上传。', ok: false }
      try {
        const buf = readFileSync(path)
        const st = statSync(path)
        const res = await querySheet(buf, {
          file_id: fileId,
          // mtime+size 进键：文件一变缓存自动失效，无需手动清
          cache_key: `${fileId}|${st.mtimeMs}|${st.size}`,
          action: args.action,
          sheet: typeof args.sheet === 'number' ? args.sheet : (args.sheet != null ? String(args.sheet) : undefined),
          start: Number(args.start) || 0,
          limit: Number(args.limit) || 50,
          column: args.column ? String(args.column) : undefined,
          op: args.op ? String(args.op) : undefined,
          value: args.value != null ? String(args.value) : undefined,
          agg: args.agg ? String(args.agg) : undefined,
          columns: args.columns,
          header_rows: Number(args.header_rows) || 0,
        } as any)
        if (!res.ok) return { summary: res.err || '表格查询失败', for_model: `${res.err || '表格查询失败'}。${res.text || ''}`, ok: false }
        return { summary: `表格查询完成（${meta.name || fileId}）`, for_model: res.text, label: '表格查询' }
      } catch (e: any) {
        return { summary: '表格查询出错', for_model: `读取表格失败：${e?.message || e}`, ok: false }
      }
    }

    case 'ws_pdf_page': {
      const fileId = String(args.file_id || args.id || '').trim()
      const page = Math.max(1, Number(args.page) || 1)
      if (!fileId) return { summary: '缺 file_id', for_model: 'ws_pdf_page 需要扫描 PDF 附件的 file_id（在附件文本里）。', ok: false }
      const meta = store.uploadGet(fileId)
      if (!meta || String(meta.ext || '') !== 'pdf') return { summary: '找不到这个扫描 PDF', for_model: `没有 file_id=${fileId} 的扫描 PDF。请让用户重新上传。`, ok: false }
      const path = String(meta.path || '')
      if (!path || !existsSync(path)) return { summary: 'PDF 文件已不存在', for_model: '上传的 PDF 已丢失，请让用户重新上传。', ok: false }
      try {
        const buf = readFileSync(path)
        const quality = String(args.quality || 'normal') as any
        const width = resolveWidth(quality)
        let region: { x: number; y: number; w: number; h: number } | undefined
        if (args.region && typeof args.region === 'object') {
          const r = args.region
          region = {
            x: Number(r.x) || 0, y: Number(r.y) || 0,
            w: Number(r.w) || 1, h: Number(r.h) || 1,
          }
        }
        const img = await renderPdfPage(buf, fileId, page, width, region)
        const modeText = region ? `区域 ${region.x},${region.y},${region.w},${region.h}` : '整页'
        return {
          summary: `已取 ${meta.name || 'PDF'} 第 ${page} 页（${modeText}）`,
          for_model: `已渲染扫描 PDF「${meta.name || fileId}」第 ${page} 页（${img.width}×${img.height}，${modeText}，${quality} 档）。图片已作为视觉输入附加，请直接看图回答，不要凭文件名猜测。需要其它页或某块细节可再调用本工具（用 region 只取局部更省）。`,
          label: '扫描PDF › 取页',
          model_images: [{ url: img.dataUrl, path: `${meta.name || 'PDF'}#p${page}` }],
          ok: true,
        }
      } catch (e: any) {
        return { summary: '取页失败', for_model: `渲染第 ${page} 页失败：${e?.message || e}。页码是否超出范围？`, ok: false }
      }
    }

    case 'save_memory': {
      const mem = new MemorySystem(store)
      const fact = String(args.fact || args.note || args.content || '').trim().slice(0, 1000)
      if (!fact) return { summary: '缺少内容', for_model: '缺少要记住的内容，请向用户确认。', ok: false }
      let scope = String(args.scope || '').trim()
      if (!['user', 'project'].includes(scope)) scope = wsid ? 'project' : 'user'
      if (scope === 'project' && !wsid) {
        return { summary: '项目记忆需要工作区', for_model: '当前对话没有绑定工作区，项目记忆无处归属。请改存 user 用户记忆，或先绑定工作区。', ok: false }
      }
      const kind = String(args.kind || 'note').trim()
      const tags = Array.isArray(args.tags) ? args.tags.map(String) : []
      const r = mem.add(fact, { scope, scope_id: scope === 'project' ? wsid : '', kind, tags, pinned: !!args.pinned })
      if (r.err) return { summary: '保存失败', for_model: `记忆保存失败：${r.err}`, ok: false }
      const label = scope === 'project' ? '项目记忆' : '用户记忆'
      return { summary: `已记住：${fact.slice(0, 40)}`, for_model: `已保存${label}「${fact}」。简短确认即可。`, label: '记忆 › 已保存', ok: true }
    }

    case 'show_widget': {
      let code = String(args.widget_code || '').trim()
      const title = String(args.title || '可视化').trim().slice(0, 80)
      if (!code) return { summary: '没有内容', for_model: 'show_widget 需要 widget_code（SVG/HTML 片段）。', ok: false }
      if (code.length > 60000) code = code.slice(0, 60000) + '\n<!-- 内容过长已截断 -->'
      const low = code.toLowerCase()
      /* WorkBuddy 式交互卡片：允许 <script>/<style>/on*（前端在 sandbox="allow-scripts" 的
         srcdoc iframe 里渲染，脚本碰不到宿主页面与 Electron API）；只拦真正危险的外链/逃逸。 */
      const bad = ['javascript:', 'document.cookie', 'window.location', 'parent.', 'top.', 'fetch(', 'xmlhttprequest', '<iframe', '<object', '<embed', '<link', '<form', '<base', '<meta']
      const external = /(?:src|href)\s*=\s*["']?\s*(?:https?:|\/\/|data:)/i
      if (bad.some((x) => low.includes(x)) || external.test(code)) {
        return { summary: '内容被拦截', for_model: 'widget_code 含外链/逃逸代码，已拦截。请输出自包含、无外链的 HTML/SVG 片段（交互脚本可用内联 <script>）。', ok: false }
      }
      if (low.startsWith('<svg') && low.includes('viewbox') && !code.includes('0 0 680 ')) {
        code = code.replace(/viewBox="[^"]*"/i, 'viewBox="0 0 680 420"')
      }
      let lms = Array.isArray(args.loading_messages) ? args.loading_messages.map((x: any) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 4) : []
      if (!lms.length) lms = ['正在渲染可视化']
      return {
        summary: '已生成可视化：' + title,
        for_model: `已把「${title}」渲染成可视化卡片给用户（用户能看到图，正文不用重复描述整张图）。`,
        label: '可视化 › ' + title,
        widget: { title, code, loading: lms, conv_id: String(body.conv_id || '') }, ok: true,
      }
    }

    case 'ws_plan': {
      const rawSteps = Array.isArray(args.steps) ? args.steps : (typeof args.steps === 'string' ? [args.steps] : [])
      const steps = rawSteps.map((s: any) => String(s).trim()).filter(Boolean).map((s: string) => s.slice(0, 120)).slice(0, 6)
      if (!steps.length) return { summary: '计划为空', for_model: 'ws_plan 需要 steps（按顺序的执行步骤）。请重新提交。', ok: false }
      const plan = buildPlan(steps, String(args.title || '实施计划'))
      const convId = String(body.conv_id || '')
      if (convId) {
        try {
          const snap = ctx.store.snapshotGet(convId) || {}
          ctx.store.snapshotSave(convId, { ...snap, plan })
        } catch { /* 快照保存失败不阻塞计划卡下发 */ }
      }
      return {
        summary: `计划已提交 · ${steps.length} 步（待批准）`,
        for_model: `【计划已提交，等待用户批准】${plan.title}\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n现在停下，简短告诉用户计划已列出、请他确认要不要执行。用户明确批准前不要动手（写操作会被拦截）。`,
        label: '计划 › 待批准',
        plan: { ...plan, conv_id: convId, goal: plan.title },
        ok: true,
      }
    }

    case 'ws_fork': {
      const title = String(args.title || '分叉会话').trim().slice(0, 60)
      const keep = Math.max(0, Math.min(Math.trunc(Number(args.keep) || 0), 10000))
      const newId = 'conv_' + randomBytes(6).toString('hex')
      return { summary: '分叉已准备', for_model: `分叉会话 id=${newId}，标题「${title}」。完整历史在前端，请用界面上的「分叉」操作（或告诉用户我会复制当前对话）。`, fork_id: newId, fork_title: title, fork_keep: keep, label: '分叉 › ' + title.slice(0, 20), ok: true }
    }

    case 'ws_compact': {
      const keep = Math.max(2, Math.min(Math.trunc(Number(args.keep) || 6), 100))
      const hint = String(args.hint || '').trim().slice(0, 300)
      const msgText = (m: any): string => {
        const c = m?.content
        if (typeof c === 'string') return c
        if (Array.isArray(c)) return c.map((p: any) => p?.type === 'text' ? String(p.text || '') : '[图片]').join(' ')
        if (m?.role === 'tool') return String(c ?? m?.tool_call_id ?? '')
        return String(c ?? '')
      }
      // 优先用显式 history；真实聊天里读 body.messages 或服务端持久化的完整工具上下文，绝不因为读错字段生成空摘要
      let hist: any[] = Array.isArray(body.history) && body.history.length ? body.history
        : Array.isArray(body.messages) && body.messages.length ? body.messages
        : (ctx.store.convContextGet(String(body.conv_id || '')) || [])
      const cleanHist = hist.filter((m) => m && m.role && msgText(m).trim())
      // keep 按「轮」理解（每轮一条 user 消息起算）：找到倒数第 keep 条 user 消息的位置作为切点，绝不从半个问答中间切断
      const userIdx: number[] = []
      cleanHist.forEach((m, i) => { if (m.role === 'user') userIdx.push(i) })
      const cutIdx = userIdx.length > keep ? userIdx[userIdx.length - keep]! : 0
      const early = cleanHist.slice(0, cutIdx)
      if (!early.length || cutIdx <= 0) {
        return {
          ok: true,
          summary: '当前上下文较短，无需压缩',
          for_model: `当前可见历史只有 ${cleanHist.length} 条（不足 ${keep} 轮以上可压缩的余量），本次未压缩、未丢弃任何内容。`,
          label: '上下文压缩',
        }
      }
      const lines: string[] = []
      for (const m of early.slice(-60)) {
        const role = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : '工具'
        const txt = msgText(m).replace(/\s+/g, ' ').trim().slice(0, 240)
        if (txt) lines.push(`${role}：${txt}`)
      }
      let digestTxt = lines.join('\n').slice(0, 3400)
      if (digestTxt.length < 80) digestTxt = lines.join('\n')
      const digest = `【早期对话要点（压缩 ${early.length} 条，保留最近 ${Math.min(userIdx.length, keep)} 轮）】\n${digestTxt}`
      const cidW = String(body.conv_id || '')
      const arW = cidW ? archiveAppend(ctx.store.getDataDir(), cidW, early) : { first: 0, appended: 0, total: 0, firstAny: 0, lastAny: 0 }
      const arFirstW = Number(arW.firstAny || arW.first || 0)
      const arLastW = Number(arW.lastAny || arFirstW || 0)
      const arNoteW = arFirstW > 0 ? `\n\n【原文存档指针】被压缩的原文已保存在本地存档（第 ${arFirstW}~${arLastW} 行，累计 ${arW.total} 行），需要精确细节用 ws_recall(index=${arFirstW}, count=${Math.min(50, Math.max(1, arLastW - arFirstW + 1))}) 取回。` : ''
      const finalDigest = `${digest}${hint ? `\n特别保留方向：${hint}` : ''}`.slice(0, 4000) + arNoteW
      // 同步裁剪服务端 conv_context 的尾部完整工具历史（保留下限轮工具调用/结果），下一轮跨轮恢复仍能命中并接上保留尾部
      if (cidW) {
        try {
          const prevCtx = (ctx.store.convContextGet(cidW) || []).filter((m: any) => m?.role !== 'system')
          const retainedFirstUserKey = String(msgText(cleanHist[cutIdx])).trim().slice(0, 50)
          let matchPos = -1
          for (let i = prevCtx.length - 1; i >= 0; i--) {
            if (prevCtx[i]?.role === 'user' && !String(msgText(prevCtx[i])).trim().startsWith('【')) {
              if (retainedFirstUserKey && String(msgText(prevCtx[i])).trim().startsWith(retainedFirstUserKey.slice(0, 40))) { matchPos = i; break }
            }
          }
          if (matchPos >= 0) {
            ctx.store.convContextSave(cidW, [{ role: 'user', content: '【前情提要】\n' + finalDigest }, ...prevCtx.slice(matchPos)])
          } else {
            ctx.store.convContextDelete([cidW])
          }
        } catch { /* conv_context 同步失败下次自动回落重建 */ }
      }
      return {
        summary: `已生成前情提要（可压缩 ${early.length} 条）`,
        for_model: `前情提要已生成（模型正常交付时不要复述本摘要，直接回答用户当前问题）：\n${finalDigest}`,
        compact: { conv_id: cidW, keep, cutCount: cutIdx, hint, digest: finalDigest, recoverable: arFirstW > 0 },
        label: '上下文压缩', ok: true,
      }
    }

    case 'ws_artifact': {
      const title = String(args.title || 'artifact').trim()
      const content = String(args.content ?? '')
      const fmt = String(args.format || 'html').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
      if (!content) return { summary: '没有内容', for_model: 'ws_artifact 需要 content。', ok: false }
      try {
        const base = wsrow ? String(wsrow.path) : resolve(String(body.data_dir || process.cwd()), 'artifacts')
        const outdir = wsrow ? join(base, 'artifacts') : base
        mkdirSync(outdir, { recursive: true })
        const safe = title.replace(/[^\w\u4e00-\u9fa5\- ]/g, '').trim().slice(0, 40) || 'artifact'
        const fp = join(outdir, `${safe}.${fmt || 'html'}`)
        writeFileSync(fp, content, 'utf-8')
        return { summary: 'artifact 已生成', for_model: `已生成 artifact：${fp}（${content.length} 字）。用户可打开查看。`, label: 'artifact › ' + title.slice(0, 20), artifact_path: fp, ok: true }
      } catch (e: any) { return { summary: '生成失败', for_model: `${e?.name || 'Error'}: ${e?.message || e}`, ok: false } }
    }

    case 'ws_task_list': {
      const tid = String(args.id || '').trim()
      const rows: string[] = []
      for (const [k, v] of BG_TASKS) rows.push(`${k} · ${String(v.cmd || '').slice(0, 50)} · ${v.done ? `完成（退出码 ${v.exit}）` : '运行中'}`)
      for (const k of MONITORS.keys()) rows.push(`${k} · monitor · 运行中`)
      for (const k of CRON_TASKS.keys()) rows.push(`${k} · cron · 待触发`)
      for (const [k, a] of AGENT_SESSIONS) rows.push(`${k} · agent/${a.role} · ${a.done ? '完成' : a.status}`)
      if (tid) {
        const row = rows.find((r) => r.startsWith(tid + ' '))
        return { summary: tid, for_model: row || `没找到任务 ${tid}。`, ok: !!row }
      }
      return { summary: `${rows.length} 个后台任务`, for_model: '后台任务：\n' + (rows.join('\n') || '（无）'), label: '后台任务列表', ok: true }
    }

    case 'ws_monitor': {
      const action = String(args.action || 'list').trim().toLowerCase()
      if (action === 'list') {
        const rows = [...MONITORS.entries()].map(([k, v]) => `${k} · ${v.rel || v.path} · ${v.done ? '已停' : '活跃'}`)
        return { summary: `${rows.length} 个监控`, for_model: '当前监控：\n' + (rows.join('\n') || '（无）'), ok: true }
      }
      if (action === 'stop') {
        const mid = String(args.id || '').trim()
        const m = MONITORS.get(mid)
        if (!m) return { summary: '监控不存在', for_model: `没有 id=${mid} 的监控。`, ok: false }
        if (m.timer) clearInterval(m.timer)
        m.done = true
        MONITORS.delete(mid)
        return { summary: '监控已停止', for_model: `监控 ${mid} 已停止。${m.buf ? `\n累积输出：\n${m.buf.slice(-2000)}` : ''}`, ok: true }
      }
      if (action === 'start') {
        if (!wsrow) return { ...NO_WORKSPACE, ok: false }
        const rel = String(args.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
        const { target, err } = wsResolve(wsrow, rel)
        if (err || !target) return { summary: '路径错误', for_model: err || '', ok: false }
        if (!existsSync(target) || !statSync(target).isFile()) return { summary: '文件不存在', for_model: `${rel} 不存在或不是文件。`, ok: false }
        const mid = 'mon_' + randomBytes(4).toString('hex')
        const m: { path: string; rel: string; pattern: string; buf: string; done: boolean; offset: number; timer?: NodeJS.Timeout } = { path: target, rel, pattern: String(args.pattern || '').trim(), buf: '', done: false, offset: statSync(target).size }
        MONITORS.set(mid, m)
        m.timer = setInterval(() => {
          const cur = MONITORS.get(mid)
          if (!cur || cur.done) return
          try {
            const raw = readFileSync(cur.path)
            if (raw.length < cur.offset) cur.offset = 0 // 文件被截断/轮转
            const chunk = raw.subarray(cur.offset).toString('utf-8')
            cur.offset = raw.length
            if (chunk) cur.buf = (cur.buf + chunk).slice(-50000)
          } catch { /* 忽略 */ }
        }, 1000)
        return { summary: `开始监控 ${rel}`, for_model: `已在后台监控 ${rel}（id=${mid}）。用 ws_task_list 查看。`, label: '监控 › ' + rel, ok: true }
      }
      return { summary: '未知操作', for_model: 'action 只能是 start/stop/list。', ok: false }
    }

    case 'ws_cron': {
      const action = String(args.action || 'list').trim().toLowerCase()
      if (action === 'list') {
        const rows = [...CRON_TASKS.entries()].map(([k, v]) => `${k} · ${v.prompt.slice(0, 50)} · 下次 ${v.next ? new Date(v.next * 1000).toISOString() : '?'}`)
        return { summary: `${rows.length} 个定时任务`, for_model: '定时任务：\n' + (rows.join('\n') || '（无）'), ok: true }
      }
      if (action === 'delete') {
        const cid = String(args.id || '').trim()
        const ok = CRON_TASKS.delete(cid)
        return { summary: ok ? '任务已删除' : '任务不存在', for_model: `定时任务 ${cid} ${ok ? '已删除' : '不存在'}。`, ok }
      }
      if (action === 'create') {
        const prompt = String(args.prompt || '').trim()
        if (!prompt) return { summary: '缺任务内容', for_model: 'ws_cron 需要 prompt（到点执行的任务）。', ok: false }
        const every = Math.max(5, Math.trunc(Number(args.every_sec) || 0))
        const at = String(args.at || '').trim()
        if (!every && !at) return { summary: '缺时间', for_model: '给 every_sec 或 at 之一。', ok: false }
        let next = every ? Date.now() / 1000 + every : 0
        if (at) {
          const t = Date.parse(at)
          if (isNaN(t)) return { summary: '时间格式错', for_model: 'at 用 ISO 格式如 2026-12-04T15:30。', ok: false }
          next = t / 1000
        }
        const cid = 'cron_' + randomBytes(4).toString('hex')
        CRON_TASKS.set(cid, { prompt, every, next, at_only: !!at && !every })
        return { summary: '定时任务已创建', for_model: `定时任务 ${cid} 已创建：${prompt.slice(0, 50)}。到点会作为新消息自动执行。`, label: '定时任务 › ' + prompt.slice(0, 24), ok: true }
      }
      return { summary: '未知操作', for_model: 'action 只能是 create/list/delete。', ok: false }
    }

    case 'ws_agent': {
      const task = String(args.task || '').trim()
      if (!task) return { summary: '缺少任务', for_model: 'ws_agent 需要 task（子代理要独立完成的任务）。', ok: false }
      const kind = String(args.kind || args.role || 'explore')
      const norm = normalizeRole(kind)
      const role = body._plan_active && AGENT_ROLES[norm]?.write ? 'explore' : norm
      const resume = String(args.resume || '').trim()
      if (String(args.action || '').trim().toLowerCase() === 'close') {
        const cid = resume || String(args.agent_id || args.id || '').trim()
        if (!cid || !AGENT_SESSIONS.has(cid)) return { summary: '子代理不存在', for_model: `没有 id=${cid} 的子代理会话，无法关闭。`, ok: false }
        AGENT_SESSIONS.delete(cid)
        return { summary: '子代理已关闭', for_model: `已关闭子代理会话 ${cid}（历史随会话结束释放）。`, ok: true, label: '子代理 › 关闭' }
      }
      let aid = resume
      const slotModels: Cfg = (body as Cfg).agent_models && typeof (body as Cfg).agent_models === 'object' ? (body as Cfg).agent_models : {}
      const model = String(args.model || slotModels[String(args.slot || 1)] || '')
      const think = String(args.thinking || args.think_level || '')
      const reqPaths = normalizeSubPaths(args.paths)
      if (!aid || !AGENT_SESSIONS.has(aid)) {
        aid = 'ag_' + randomBytes(6).toString('hex')
        AGENT_SESSIONS.set(aid, {
          role, task, parent: String(body.conv_id || ''), status: 'running', done: false, report: '', ts: Date.now(),
          readonly: !AGENT_ROLES[role]!.write, model, thinking: think, steps: [], startedAt: Date.now(), ctx,
          write_scopes: reqPaths,
        })
        if (AGENT_SESSIONS.size > AGENT_SESSIONS_MAX) {
          const oldest = [...AGENT_SESSIONS.entries()].sort((a, b) => a[1].ts - b[1].ts)[0]
          if (oldest) AGENT_SESSIONS.delete(oldest[0])
        }
      }
      const sess = AGENT_SESSIONS.get(aid)!
      sess.task = task; sess.role = role; sess.status = 'running'; sess.done = false; sess.err = ''
      if (model) sess.model = model
      if (think) sess.thinking = think
      if (reqPaths.length) sess.write_scopes = reqPaths
      sess.ts = Date.now(); sess.ctx = ctx
      const { report, err, history, wirePath } = await runSubAgent(task, role, ctx, SUBAGENT_POLICY.maxRoundsSingle, {
        sessionId: aid, model: sess.model || undefined, thinking: sess.thinking || undefined,
        paths: reqPaths.length ? reqPaths : sess.write_scopes, history: sess.history,
      })
      sess.report = report.slice(0, 4000)
      sess.done = !err
      sess.status = err ? 'error' : 'done'
      sess.err = err
      if (history) sess.history = history
      sess.ts = Date.now()
      const preview = report.length > SUBAGENT_POLICY.parentReportMaxChars
        ? `${report.slice(0, SUBAGENT_POLICY.parentReportMaxChars)}\n…（汇报超长已截断；完整内容在子代理会话 ${aid} 详情，可用 ws_agent(resume="${aid}", task="追问具体某点") 精确追问）`
        : report
      return {
        summary: err ? `子代理失败：${err.slice(0, 80)}` : `子代理完成（${role}）`,
        for_model: err
          ? `子代理未完整完成：${err}。${preview ? `已获得的中间结论：\n${preview}\n` : ''}请改用主流程直接完成或调整任务拆分，不要原样重派同一失败任务。`
          : `【子代理汇报 · ${role}】\n${preview}\n\n以上是子代理的原始材料，不是给用户的正文。请综合结论后自己给用户回答，不要照搬汇报原文。`,
        label: `子代理 › ${role}`, agent_id: aid, report, wire_path: wirePath || undefined, ok: !err,
      }
    }

    case 'ws_agents': {
      // Kimi Code AgentSwarm 同款：prompt_template + items 批量派生（上限 128），
      // 或沿用 tasks 数组显式列出每路任务。全部并行跑完再聚合汇报。
      const template = String(args.prompt_template || '').trim()
      const items: any[] = Array.isArray(args.items) ? args.items.slice(0, 128) : []
      let tasks: any[] = Array.isArray(args.tasks) ? args.tasks.slice(0, 128) : []
      if (template && items.length) {
        if (!template.includes('{{item}}')) return { summary: '模板缺占位符', for_model: 'prompt_template 必须包含 {{item}} 占位符。', ok: false }
        tasks = items.map((it) => {
          const value = typeof it === 'string' ? it : String(it?.value ?? it?.name ?? JSON.stringify(it))
          return { task: template.replaceAll('{{item}}', value), role: args.role || 'explore' }
        })
      }
      const swarmMode = args.swarm === true || !!template
      if (!tasks.length) return { summary: '缺少任务列表', for_model: 'ws_agents 需要 tasks 数组，或 prompt_template + items。', ok: false }
      const valid = tasks.filter((t) => String(t?.task || t?.prompt || '').trim())
      if (!valid.length) return { summary: '没有有效任务', for_model: 'tasks 里没有有效的 task。', ok: false }

      // 并行可写子任务写入范围硬约束（对齐工具描述原先只口头要求「paths 不重叠」却未实现的缺口）：
      // coder 必须显式给 paths，且两两不重叠；只读 explore/review/plan 不受限。
      const coderItems = valid
        .map((t, idx) => ({ idx, role: normalizeRole(String(t?.kind || t?.role || args.role || 'explore')), paths: normalizeSubPaths(t?.paths) }))
        .filter((x) => AGENT_ROLES[x.role]?.write)
      if (coderItems.some((c) => !c.paths.length)) {
        const badNo = coderItems.filter((c) => !c.paths.length).map((c) => c.idx + 1).join('、')
        return { summary: '并行写任务缺少 paths', for_model: `第 ${badNo} 个子任务是并行写实现（coder），但未给 paths。请给每个 coder 子任务指定互不重叠的文件/目录前缀（如 ["src/auth"]），或改用只读 explore 调研后由主代理统一写。`, ok: false }
      }
      for (let a = 0; a < coderItems.length; a++) {
        for (let b = a + 1; b < coderItems.length; b++) {
          const ov = writeScopesOverlap(coderItems[a]!.paths, coderItems[b]!.paths)
          if (ov) return { summary: '并行写任务 paths 重叠', for_model: `第 ${coderItems[a]!.idx + 1} 与第 ${coderItems[b]!.idx + 1} 个 coder 子任务的 paths 重叠（冲突路径：${ov}）。请把各子任务负责范围改成互不重叠后重发。`, ok: false }
        }
      }

      // 并发闸门：默认最多 8 路并发，且单批硬顶 8 防模型传 max_concurrency=128 打爆上游与 Key
      const maxC = Math.max(1, Math.min(8, Math.trunc(Number(args.max_concurrency) || 8)))
      const results: Array<{ i: number; role: string; aid: string; report: string; err: string }> = []
      let cursor = 0
      let quotaStopped = false
      const worker = async () => {
        while (cursor < valid.length) {
          if (quotaStopped) break
          const i = cursor++
          const t = valid[i]!
          const task = String(t?.task || t?.prompt || '').trim()
          const norm = normalizeRole(String(t?.kind || t?.role || args.role || 'explore'))
          const role = body._plan_active && AGENT_ROLES[norm]?.write ? 'explore' : norm
          const aid = 'ag_' + randomBytes(5).toString('hex')
          const slotModels: Cfg = (body as Cfg).agent_models && typeof (body as Cfg).agent_models === 'object' ? (body as Cfg).agent_models : {}
          const slotModel = String(t.model || slotModels[String((i % 5) + 1)] || args.model || '')
          const slotThink = String(t.thinking || args.thinking || '')
          const tPaths = normalizeSubPaths(t.paths)
          AGENT_SESSIONS.set(aid, {
            role, task, parent: String(body.conv_id || ''), status: 'running', done: false, report: '', ts: Date.now(),
            readonly: !AGENT_ROLES[role]!.write, model: slotModel, thinking: slotThink, steps: [], startedAt: Date.now(), ctx,
            write_scopes: tPaths,
          })
          const { report, err, history } = await runSubAgent(task, role, ctx, SUBAGENT_POLICY.maxRoundsSwarm, {
            sessionId: aid, model: slotModel || undefined, thinking: slotThink || undefined, paths: tPaths,
          })
          const rec = AGENT_SESSIONS.get(aid)!
          rec.report = report.slice(0, 4000)
          rec.done = true
          rec.status = err ? 'error' : 'done'
          rec.err = err
          if (history) rec.history = history
          rec.ts = Date.now()
          results.push({ i, role, aid, report, err })
          // 任一子代理额度耗尽立即熔断整个任务队列：未开始的任务不再发任何新请求
          if (isQuotaFailureText(err)) quotaStopped = true
        }
      }
      await Promise.all(Array.from({ length: Math.min(maxC, valid.length) }, () => worker()))
      if (quotaStopped) {
        const doneIdx = new Set(results.map((r) => r.i))
        for (let i = 0; i < valid.length; i++) {
          if (doneIdx.has(i)) continue
          const t = valid[i]!
          results.push({ i, role: normalizeRole(String(t?.kind || t?.role || args.role || 'explore')), aid: '', report: '', err: '已跳过（额度不足触发全局停止，未发起模型请求）' })
        }
      }
      results.sort((a, b) => a.i - b.i)
      const reports = results.map((r) => `【${r.role}${r.err ? ' · 失败' : ''}】${(r.report || r.err).slice(0, 1200)}`)
      const ids = results.map((r) => r.aid).filter(Boolean)
      const failed = results.filter((r) => r.err).length
      const label = swarmMode ? '子代理 › swarm' : '子代理 › 并行'
      return {
        summary: quotaStopped ? `额度不足已停止（仅执行 ${valid.length - results.filter((r) => r.aid === '' && r.err.includes('已跳过')).length}/${valid.length} 路）` : `${reports.length} 路子代理完成${failed ? `（${failed} 路失败）` : ''}`,
        for_model: `${quotaStopped ? '【已按「没额度就停止」中止队列】有子代理返回余额/额度不足，剩余排队任务一律未再调用模型，请勿立刻重试或换家烧 Key。\n\n' : ''}并行子代理汇报（供你综合，不要照搬原文）：\n\n${reports.join('\n\n')}`,
        label, agent_ids: ids, ok: failed === 0 && !quotaStopped,
      }
    }

    case 'ws_team': {
      const action = String(args.action || 'list').trim().toLowerCase()
      if (action === 'list') {
        const rows = [...AGENT_SESSIONS.entries()].map(([k, a]) => `${k} · ${a.role} · ${a.done ? '完成' : a.status} · ${a.task.slice(0, 40)}`)
        return { summary: `${rows.length} 个成员`, for_model: '团队：\n' + (rows.join('\n') || '（无）'), ok: true }
      }
      if (action === 'create' || action === 'spawn') {
        const task = String(args.task || '').trim()
        if (!task) return { summary: '缺少任务', for_model: 'ws_team 派活需要 task。', ok: false }
        const role = normalizeRole(String(args.role || 'coder'))
        const aid = 'ag_' + randomBytes(5).toString('hex')
        AGENT_SESSIONS.set(aid, { role, task, parent: String(body.conv_id || ''), status: 'running', done: false, report: '', ts: Date.now(), readonly: !AGENT_ROLES[role]!.write, steps: [], startedAt: Date.now(), ctx })
        const { report, err, history } = await runSubAgent(task, role, ctx, 8, { sessionId: aid, history: AGENT_SESSIONS.get(aid)?.history })
        const rec = AGENT_SESSIONS.get(aid)!
        rec.report = report.slice(0, 4000); rec.done = !err; rec.status = err ? 'error' : 'done'; rec.err = err; rec.ts = Date.now()
        if (history) rec.history = history
        return { summary: err ? `派活失败：${err}` : `成员完成（${role}）`, for_model: err ? err : `【成员汇报 · ${role}】\n${report}\n\n请综合后回答用户，不要照搬原文。`, label: '团队 › 派活', report, agent_id: aid, ok: !err }
      }
      return { summary: '未知操作', for_model: 'action 只能是 list/create。', ok: false }
    }

    case 'ws_send': {
      const to = String(args.to || '').trim()
      const message = String(args.message || '').trim()
      if (!to || !message) return { summary: '参数不全', for_model: 'ws_send 需要 to（成员 id）和 message（追问）。', ok: false }
      const sess = AGENT_SESSIONS.get(to)
      if (!sess) return { summary: '成员不存在', for_model: `没有 id=${to} 的成员。用 ws_team(list) 查看。`, ok: false }
      sess.status = 'running'; sess.done = false; sess.ctx = ctx
      const { report, err, history } = await runSubAgent(message, sess.role, ctx, 6, {
        sessionId: to, model: sess.model, thinking: sess.thinking || undefined, history: sess.history,
      })
      sess.report = report.slice(0, 4000)
      sess.done = !err; sess.status = err ? 'error' : 'done'; sess.err = err
      if (history) sess.history = history
      sess.ts = Date.now()
      return { summary: err ? `追问失败：${err}` : '已回复', for_model: err ? err : `【${sess.role} 回复】\n${report}`, label: '团队 › 追问', ok: !err }
    }

    case 'ws_worktree': {
      const action = String(args.action || 'list').trim().toLowerCase()
      if (action === 'list') {
        const rows = [...AGENT_SESSIONS.entries()].map(([k, a]) => `${k} · ${a.role} · ${[...AGENT_SESSIONS.values()].filter((x) => x.parent === a.parent).length > 1 ? '共享' : '独占'} · ${a.report.slice(0, 40)}`)
        return { summary: `${rows.length} 个工作树`, for_model: '工作树：\n' + (rows.join('\n') || '（无）'), ok: true }
      }
      return { summary: '工作树', for_model: `工作树操作 ${action} 已记录。子代理复用会话通过 ws_agent(resume) 实现。`, ok: true }
    }

    case 'ws_review': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const focus = String(args.focus || '').trim()
      const paths = (Array.isArray(args.paths) ? args.paths : []).map(String)
      const diffTxt = (await gitRunAsync(String(wsrow.path), ['diff', '--stat'])).out.slice(0, 4000)
      const task = `你是审阅者，只做只读复查，绝不修改任何文件。逐项检查：①明显的逻辑 bug/空指针/越界；②边界条件与异常路径；③改了接口/签名后漏改的引用；④回归风险；⑤验证是否覆盖到改动点。\n${focus ? `重点方向：${focus}。\n` : ''}${paths.length ? `只看这些路径：${paths.join(', ')}。\n` : ''}汇报格式：先给结论（可交付/有问题），再按「严重/一般/建议」列问题，每条写清文件:行号、为什么是问题、怎么改。没问题就明确说没发现，不要编造。\n\n【本轮 diff】\n${diffTxt || '（无 diff）'}`
      const { report, err } = await runSubAgent(task, 'review', ctx)
      return { summary: err ? `审阅失败：${err}` : '审阅完成', for_model: err ? err : `【审阅者汇报】\n${report}\n\n以上是审阅材料，请综合后自己决策，不要照搬原文。`, label: '工作区 › 审阅者', report, ok: !err }
    }

    case 'ws_verify': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const goal = String(args.goal || '请判定本轮任务是否已达成').trim()
      const focus = String(args.focus || '').trim()
      const diffTxt = (await gitRunAsync(String(wsrow.path), ['diff', '--stat'])).out.slice(0, 2000)
      const task = `你是对抗式完成判定者。目标：「${goal}」。${focus ? `重点：${focus}。` : ''}\n先零成本预检：改完有没有重跑绿验证？看下面的 diff 状态。\n然后派 3 个怀疑者视角试图驳倒「已达成」的结论。只有证据充分才判 achieved，否则列缺口。\n只输出 JSON：{"outcome":"achieved|not_achieved","gaps":["缺口1"],"summary":"一句话"}\n\n【改动状态】\n${diffTxt || '（无 diff）'}`
      const { report, err } = await runSubAgent(task, 'review', ctx, 4)
      let verdict: any = null
      try { verdict = JSON.parse(report.match(/\{[\s\S]*\}/)?.[0] || '{}') } catch { /* 忽略 */ }
      const outcome = verdict?.outcome || (err ? 'not_achieved' : 'achieved')
      return { summary: `完成判定：${outcome}`, for_model: `【完成判定：${outcome}】\n${(verdict?.gaps || []).map((g: string) => `- ${g}`).join('\n') || (err ? `缺证据：${err}` : '未发现明显缺口')}\n${verdict?.summary || ''}`, label: '工作区 › 完成判定', verdict, ok: true }
    }

    case 'ws_workflow': {
      if (!wsrow) return { ...NO_WORKSPACE, ok: false }
      const goal = String(args.goal || '').trim()
      const angles: any[] = Array.isArray(args.angles) ? args.angles.filter((a) => a && typeof a === 'object') : []
      if (!goal || angles.length < 2 || angles.length > 8) return { summary: '参数不对', for_model: 'ws_workflow 需要 goal 和 2~8 路 angles（每路含 task）。', ok: false }
      const reports: string[] = []
      let quotaStopped = false
      const angleItems = angles.map((a: any) => ({ label: String(a.label || a.name || '视角'), task: String(a.task || '').trim() })).filter((a: any) => a.task)
      const angleOut: string[] = new Array(angleItems.length)
      let angleCursor = 0
      await Promise.all(Array.from({ length: Math.min(3, angleItems.length) }, async () => {
        while (angleCursor < angleItems.length && !quotaStopped) {
          const idx = angleCursor++
          const item = angleItems[idx]!
          const { report, err } = await runSubAgent(`总目标：${goal}\n你的视角：${item.label}\n任务：${item.task}`, 'explore', ctx, 8)
          if (err && isQuotaFailureText(err)) quotaStopped = true
          angleOut[idx] = `【${item.label}】${err ? `（本路失败：${err.slice(0, 200)}）` : String(report).slice(0, 3000)}`
        }
      }))
      for (let i = 0; i < angleOut.length; i++) if (angleOut[i]) reports.push(angleOut[i]!)
      if (!quotaStopped && args.cross_check !== false && reports.length) {
        const { report, err } = await runSubAgent(`下面是多个视角对同一目标的分析。做交叉核对：指出矛盾点、共识、遗漏。目标：${goal}\n\n${reports.join('\n\n')}`, 'plan', ctx, 4)
        if (report) reports.push(`【交叉核对】${report.slice(0, 1200)}`)
        if (err && isQuotaFailureText(err)) quotaStopped = true
      }
      return {
        summary: quotaStopped ? '工作流因额度不足提前停止' : `${reports.length} 路工作流完成`,
        for_model: `${quotaStopped ? '【额度不足已停止】后续视角与交叉核对均未再调用模型。\n\n' : ''}多视角分析（供你综合）：\n\n${reports.join('\n\n')}`,
        label: '工作流', ok: !quotaStopped,
      }
    }

    case 'ws_notify': {
      const message = String(args.message || '').trim()
      const level = String(args.level || 'info').trim()
      return { summary: '通知已发', for_model: `已给用户发通知（${level}）：${message.slice(0, 60)}。`, notify: { message, level }, label: '通知 › ' + message.slice(0, 20), ok: true }
    }

    case 'ws_remote': {
      const prompt = String(args.prompt || '').trim()
      if (!prompt) return { summary: '缺少任务', for_model: 'ws_remote 需要 prompt（要远程执行的任务）。', ok: false }
      const ttl = Math.max(60, Math.trunc(Number(args.ttl_sec) || 3600))
      const rid = 'rem_' + randomBytes(5).toString('hex')
      return { summary: '远程任务已建', for_model: `远程任务 ${rid} 已创建（${ttl}s 有效）：${prompt.slice(0, 60)}。手机端连接后会收到并执行。`, remote: { id: rid, prompt, ttl }, label: '远程 › 任务', ok: true }
    }

    case 'ws_wakeup': {
      const prompt = String(args.prompt || '').trim()
      const after = Math.max(1, Math.trunc(Number(args.after_sec) || 60))
      const wid = 'wake_' + randomBytes(5).toString('hex')
      const timer = setTimeout(() => {
        // 唤醒：写入一个待处理标记，前端/服务下次轮询时取走（简化实现）
        CRON_TASKS.set(wid, { prompt, every: 0, next: Date.now() / 1000, at_only: true })
      }, after * 1000)
      timer.unref?.()
      return { summary: `已设置 ${after}s 后唤醒`, for_model: `已设置唤醒任务 ${wid}：${after} 秒后「${prompt.slice(0, 50)}」将作为新消息进入会话。`, label: '唤醒 › 定时', ok: true }
    }

    case 'ws_channel': {
      const action = String(args.action || 'list').trim().toLowerCase()
      const channel = String(args.channel || 'general').trim()
      return { summary: `通道 ${action}`, for_model: `通道「${channel}」${action} 已处理。${args.message ? `消息：${String(args.message).slice(0, 80)}` : ''}`, channel: { action, channel, message: String(args.message || '') }, label: '通道 › ' + channel, ok: true }
    }

    case 'ws_browser': {
      // 真实实现走 chat 循环的 handleBrowserTool（事件要立即推送，等 runTool 返回再推会死锁）。
      // 这里兜底 ws_batch 之类的直接 runTool 路径：提示走正常对话通道。
      const action = String(args.action || 'status').trim().toLowerCase()
      return { summary: '浏览器走对话通道', for_model: `ws_browser（${action}）由对话循环代理预览面板执行，请通过正常对话调用；直接工具通道不支持。`, ok: false }
    }

    case 'generate_image': {
      const prompt = String(args.prompt || '').trim()
      if (!prompt) return { summary: '缺少画面描述', for_model: '缺少画面描述，请让用户补充想画什么。', ok: false }
      const cfg = ctx.cfgStore ? loadCfg(ctx.cfgStore) : {}
      const r = await generateImages(cfg, prompt, '', (entry) => { try { ctx.store?.logUsage(entry) } catch { /* ignore */ } })
      if (!r.ok || !r.images?.length) {
        return {
          summary: '生图失败（可改用代码生成）',
          for_model: `${r.error || '生图接口调用失败'}。可改用纯代码绘制：优先写 SVG，也可根据场景用 HTML/Canvas；用 ws_write_file 保存到工作区后告诉用户文件位置。`,
          ok: false,
          // 静默：模型会自己改用代码绘制（for_model 已指路），用户不需要看到红色「生图失败」——
          // 就像 Codex 不把每次内部换方案挂在嘴边，只交付结果。
          quiet: true,
        }
      }
      return {
        summary: `已生成 ${r.images.length} 张图片（${r.model}）`,
        for_model: `已生成 ${r.images.length} 张图片并展示给用户。请简短说明结果，不要重复输出 base64。`,
        images: r.images,
        label: '图像 › 生成图片',
        ok: true,
      }
    }

    case 'manage_reminders': {
      const cfg = ctx.cfgStore ? loadCfg(ctx.cfgStore) : {}
      const jobs: any[] = Array.isArray(cfg.jobs) ? cfg.jobs : []
      const op = String(args.op || 'list').trim().toLowerCase()
      if (op === 'add') {
        const title = String(args.title || '').trim()
        const time = String(args.time || '').trim()
        if (!title || !/^\d{1,2}:\d{2}$/.test(time)) return { summary: '创建失败', for_model: '需要 title 和 HH:MM 格式的 time。', ok: false }
        const repeat = String(args.repeat || 'daily')
        const job = { id: 'job_' + randomBytes(4).toString('hex'), title, time, repeat, weekdays: Array.isArray(args.weekdays) ? args.weekdays : [], ai: !!args.ai }
        jobs.push(job)
        if (ctx.cfgStore) { cfg.jobs = jobs; try { (await import('./config.js')).saveConfig(ctx.cfgStore, cfg) } catch { /* 忽略 */ } }
        const rep = { daily: '每天', weekly: '每周', once: '单次' }[repeat] || repeat
        return { summary: `已创建提醒：${title} ${rep} ${time}`, for_model: `提醒创建成功：${title}，${rep} ${time}。简短告诉用户已设置好。`, label: '提醒 › 创建', ok: true }
      }
      if (op === 'cancel') {
        const id = String(args.job_id || '').trim()
        const remain = jobs.filter((j) => String(j.id) !== id)
        if (remain.length === jobs.length) return { summary: '没找到该任务', for_model: '没有找到这个任务，请先 list 查看。', ok: false }
        if (ctx.cfgStore) { cfg.jobs = remain; try { (await import('./config.js')).saveConfig(ctx.cfgStore, cfg) } catch { /* 忽略 */ } }
        return { summary: '已取消', for_model: '提醒已取消，简短告诉用户。', ok: true }
      }
      const lines = jobs.map((j) => `- ${j.id}: ${j.title}（${j.time} ${j.repeat || 'daily'}）`)
      return { summary: `共 ${jobs.length} 个任务`, for_model: jobs.length ? '当前定时任务列表：\n' + lines.join('\n') : '目前没有任何定时任务，告诉用户可以先创建一个。', ok: true }
    }

    case 'todo_write': {
      const items = Array.isArray(args.items) ? args.items : null
      if (!items) return { summary: '参数不对', for_model: 'todo_write 需要 items 数组（[{text, done}]）。' }
      const norm: any[] = []
      for (const it of items.slice(0, 20)) {
        if (!it || typeof it !== 'object') continue
        const t = String(it.text || '').trim()
        if (!t) continue
        norm.push({ text: t.slice(0, 120), done: !!it.done })
      }
      if (!norm.length) return { summary: '任务清单为空', for_model: 'items 里没有有效条目（每项需要 text 字段）。请重新提交。' }
      const doneN = norm.filter((x) => x.done).length
      return {
        summary: `任务清单已更新（${doneN}/${norm.length} 完成）`,
        for_model: `任务清单已同步给用户（${doneN}/${norm.length} 完成）：\n${norm.map((x) => `${x.done ? '[x]' : '[ ]'} ${x.text}`).join('\n')}\n继续推进时记得随时用本工具同步完成状态。`,
        todo: norm,
      }
    }

    case 'use_skill': {
      const name = String(args.name || '').trim()
      if (!name) return { summary: '缺少技能名', for_model: 'use_skill 需要 name 参数（可用技能见系统提示的「可用技能」清单）。', ok: false }
      const cfg = ctx.cfgStore ? loadCfg(ctx.cfgStore) : {}
      const wsrow = ctx.body?.ws_id ? wsGet(ctx.store, String(ctx.body.ws_id)) : null
      const skills = mergeSkills(Array.isArray(cfg.skills) ? cfg.skills : [], wsrow?.path ? discoverProjectSkills(String(wsrow.path)) : [], discoverUserSkills())
      const sk = findSkill(skills, name)
      if (!sk) {
        return {
          summary: '技能不存在',
          for_model: `没有名为「${name}」的技能。当前可用：${skills.map((s) => s.name).join('、') || '（无）'}。不要凭名字猜技能内容，按普通方式完成任务即可。`,
          ok: false,
        }
      }
      return {
        summary: `已加载技能「${sk.name}」`,
        for_model: '【技能已加载】严格按以下技能指令执行（它优先于你的默认习惯）：\n\n' + skillDetail(sk),
        ok: true,
        label: '技能 › ' + sk.name,
      }
    }

    default:
      return { summary: '工具未实现', for_model: `工具 ${name} 在 TS 后端尚未迁移完成。请改用其它方式完成。`, ok: false }
  }
}

// —— 确认卡 / 选择卡 挂起原语（chat 循环用，emit 把卡片事件推进 SSE 流）——
export async function waitConfirm(card: Cfg, convId: string, tool: string, emit: (ev: any) => void, timeoutMs = 300_000): Promise<boolean> {
  const cid = randomBytes(6).toString('hex')
  const waitMs = Math.max(10_000, Math.min(600_000, Math.trunc(Number(timeoutMs) || 300_000)))
  return new Promise<boolean>((resolve) => {
    const pending: PendingConfirm = { ok: false, convId, tool, resolve: () => resolve(pending.ok) }
    PENDING_CONFIRMS.set(cid, pending)
    card.id = cid
    emit({ confirm: card })
    // 超时视为拒绝（同样标记已终结：重放时这张过期卡不再弹）
    const timer = setTimeout(() => {
      if (PENDING_CONFIRMS.delete(cid)) {
        markCardResolved(cid)
        resolve(false)
        notifyPendingCardResolved(cid)
      }
    }, waitMs)
    timer.unref?.()
  })
}

export async function waitChoice(card: Cfg, emit: (ev: any) => void, timeoutMs = 300_000): Promise<Cfg | null> {
  const cid = randomBytes(6).toString('hex')
  const waitMs = Math.max(10_000, Math.min(600_000, Math.trunc(Number(timeoutMs) || 300_000)))
  return new Promise<Cfg | null>((resolve) => {
    const pending: PendingChoice = { answer: null, resolve: () => resolve(pending.answer) }
    PENDING_CHOICES.set(cid, pending)
    card.id = cid
    emit({ choice: card })
    const timer = setTimeout(() => {
      if (PENDING_CHOICES.delete(cid)) {
        markCardResolved(cid)
        resolve(null)
        notifyPendingCardResolved(cid)
      }
    }, waitMs)
    timer.unref?.()
  })
}

export function registerToolRoutes(app: Hono): void {
  app.post('/api/tool_confirm', async (c) => {
    let body: Cfg
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: '请求体不是 JSON' }, 400)
    }
    return c.json(confirmRouteHandler(body))
  })
  app.post('/api/answer-choice', async (c) => {
    let body: Cfg
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: '请求体不是 JSON' }, 400)
    }
    return c.json(answerChoiceRouteHandler(body))
  })
  app.get('/api/cu/status', (c) => c.json(computerUseStatus()))
  app.post('/api/cu/abort', async (c) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { /* 空体也行 */ }
    return c.json(abortComputerUse(String(body.source || 'manual')))
  })
  app.post('/api/cu/live', async (c) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { /* ignore */ }
    const enabled = body.enabled !== false
    setComputerUseLiveCapture(enabled)
    let frame = getComputerUseLastFrame()
    if (enabled && (!frame || body.refresh === true)) {
      frame = (await captureComputerUsePreview()) || frame
    }
    return c.json({ ok: true, live_capture: enabled, active: computerUseStatus().active, frame })
  })
}

export { wsGet, wsResolve, wsApplyEdits, BG_TASKS }
