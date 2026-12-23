/** 服务端错误 / 状态文案的英文兜底翻译。
 *
 *  前端自己的文案都已走 t()；这里处理后端 routes / chat.ts 直接返回的中文 error / detail
 *  （经 toast、消息错误条、MCP 卡片、doctor 面板等展示）。中文界面原样返回；
 *  英文界面按「精确表 + 句式规则」翻译，未覆盖的保持原文（总比丢信息好）。 */
import { lang } from './i18n'

const EXACT: Record<string, string> = {
  '缺少消息内容': 'Missing message content',
  '任务不存在或已过期': 'Task does not exist or has expired',
  '请求体不是 JSON': 'Request body is not JSON',
  '请求必须是 multipart/form-data': 'Request must be multipart/form-data',
  '缺少文件': 'Missing file',
  '缺少音频文件': 'Missing audio file',
  '文件为空': 'File is empty',
  '文件超过 25MB': 'File exceeds 25MB',
  '文件超过 25MB，资料库暂不支持': 'File exceeds 25MB — not supported by the knowledge base yet',
  '文件超过 200MB，暂不支持下载': 'File exceeds 200MB — download not supported yet',
  '未配置语音识别模型': 'Speech recognition model is not configured',
  '模型调用失败': 'Model call failed',
  '没有指定模型': 'No model specified',
  '该运营商没有配置 base_url': 'This provider has no base_url configured',
  '不是合法的 JSON 文本': 'Not valid JSON text',
  '不是合法的 MCP 配置（需要 servers 数组或 mcpServers 映射）': 'Invalid MCP config (needs a servers array or mcpServers map)',
  '配置里没有可用的 MCP 服务器（每个都需要 command 或 url）': 'No usable MCP servers in config (each needs command or url)',
  'MCP 服务器不存在': 'MCP server not found',
  '服务器不存在': 'Server not found',
  '缺少 command 或 url': 'Missing command or url',
  '缺少名称': 'Missing name',
  '已存在，跳过': 'Already exists — skipped',
  '缺少 device_id': 'Missing device_id',
  '需要主口令': 'Master passcode required',
  '缺少加入码': 'Missing join code',
  '电脑端已关闭「允许新手机配对」': 'Phone pairing is disabled on the desktop',
  '加入码无效或已过期，请在电脑端重新生成': 'Join code is invalid or expired — regenerate it on the desktop',
  '请求次数过多，加入码已作废，请重新扫码': 'Too many attempts — join code invalidated, please scan again',
  '配对请求不存在或已过期': 'Pairing request does not exist or has expired',
  '没有这个待确认请求': 'No such pending request',
  '请求已超时，让手机重新扫码': 'Request timed out — ask the phone to scan again',
  '没有这个请求': 'No such request',
  '没有这个设备': 'No such device',
  '缺少 id 或 name': 'Missing id or name',
  '需要 http(s) 链接': 'An http(s) URL is required',
  '参数不是合法的 JSON 对象，如 {"path":"a.txt"}': 'Args must be a valid JSON object, e.g. {"path":"a.txt"}',
  '任务不存在': 'Task not found',
  'conv_id 与 action(approve/reject) 必填': 'conv_id and action(approve/reject) are required',
  '没有待批准的计划': 'No plan pending approval',
  '上游 200 但正文与工具调用都为空': 'Upstream returned 200 but both content and tool calls are empty',
  'perm 只允许 ask / auto / full': 'perm only allows ask / auto / full',
  '缺少 perm 或 grp': 'Missing perm or grp',
  '缺少 question': 'Missing question',
  '缺少 text': 'Missing text',
  '缺少 model': 'Missing model',
  'rules 必须是数组': 'rules must be an array',
  '市场索引不是合法 JSON': 'Market index is not valid JSON',
  '无法执行（可能缺 DLL 或架构不匹配）': 'Cannot execute (missing DLL or architecture mismatch)',
  '无法确定旧路径前缀，请显式传 old_prefix': 'Cannot determine the old path prefix — pass old_prefix explicitly',
  '工作区不存在': 'Workspace does not exist',
  '路径不存在（可能已被移动或删除）': 'Path does not exist (it may have been moved or deleted)',
  '文件系统浏览请用 ws_list_dir 工具': 'Use the ws_list_dir tool to browse the filesystem',
  '未配置 market_url': 'market_url not configured',
  '市场暂不可达': 'Marketplace unreachable',
  '未绑定工作区，跳过': 'No workspace bound — skipped',
  '未设置': 'Not set',
  '识别失败': 'Recognition failed',
  '上传失败': 'Upload failed',
  '下载失败': 'Download failed',
  '保存失败': 'Save failed',
  '删除失败': 'Delete failed',
  '读取失败': 'Read failed',
  '创建失败': 'Create failed',
  '还原失败': 'Restore failed',
  '重命名失败': 'Rename failed',
  '打开失败': 'Open failed',
  '生成失败': 'Generation failed',
  '配置读取失败': 'Failed to read config',
  '没有运营商配置了模型': 'No provider configured for model',
  '未知错误': 'Unknown error',
}

const PREFIX: Record<string, string> = {
  '上游返回': 'Upstream returned',
  '识别服务返回': 'Recognition service returned',
  '合成服务返回': 'TTS service returned',
  '拉取失败': 'Fetch failed',
  '市场暂不可达': 'Marketplace unreachable',
  '配置读取失败': 'Failed to read config',
  '任务异常': 'Task error',
  '任务恢复异常': 'Task resume error',
  '写入失败': 'Write failed',
  '读取失败': 'Read failed',
  '读取目录失败': 'Failed to read directory',
  '创建失败': 'Create failed',
  '删除失败': 'Delete failed',
  '还原失败': 'Restore failed',
  '重命名失败': 'Rename failed',
  '生成失败': 'Generation failed',
  '无法连接': 'Cannot connect to',
  '连接出错': 'Connection error',
  '写入后有语法错误': 'Syntax errors after write',
}

/** 服务端中文文案 → 英文（英文界面才生效；已是英文/未命中规则原样返回） */
export function localizeServerMessage(s: string): string {
  const raw = String(s || '')
  if (!raw || lang.value !== 'en') return raw
  if (EXACT[raw]) return EXACT[raw]

  let m: RegExpExecArray | null
  // 上游返回 500 / 上游返回 500: body
  m = /^上游返回\s*(\d+)(?::\s*([\s\S]*))?$/.exec(raw)
  if (m) return `Upstream returned ${m[1]}${m[2] ? ': ' + m[2] : ''}`
  // 识别服务返回 N: detail
  m = /^(识别服务返回|合成服务返回)\s*(\d+)(?::\s*([\s\S]*))?$/.exec(raw)
  if (m) return `${PREFIX[m[1]!] || m[1]} ${m[2]}${m[3] ? ': ' + m[3] : ''}`
  // 没有运营商配置了模型 X
  m = /^没有运营商配置了模型\s+(.+)$/.exec(raw)
  if (m) return `No provider configured for model ${m[1]}`
  // 缺少 XXX
  m = /^缺少\s*(.+)$/.exec(raw)
  if (m) return `Missing ${m[1]}`
  // 文件超过 NMB，xxx
  m = /^文件超过\s*(\d+)\s*MB(.*)$/.exec(raw)
  if (m) return `File exceeds ${m[1]}MB${m[2] || ''}`
  // 前缀类：写入失败：xxx / 读取失败：xxx / 任务异常：xxx / 无法连接 X：detail
  for (const k of Object.keys(PREFIX)) {
    if (raw.startsWith(k)) {
      const rest = raw.slice(k.length)
      const sep = rest.startsWith('：') || rest.startsWith(':') ? ': ' : ' '
      return PREFIX[k] + (rest ? sep + rest.replace(/^[：:]\s*/, '') : '')
    }
  }
  // 「X 失败：detail」
  m = /^(.+?)失败：([\s\S]+)$/.exec(raw)
  if (m) return `${m[1]} failed: ${m[2]}`
  // 市场索引拉取失败：...
  if (raw.startsWith('市场索引拉取失败')) return 'Failed to fetch the market index' + raw.slice('市场索引拉取失败'.length)
  // 文件过大 / 超过大小
  m = /^文件过大（(.+)）$/.exec(raw)
  if (m) return `File too large (${m[1]})`
  return raw
}

/** doctor 面板的明细（服务端拼的中文短句） */
export function localizeDoctorDetail(s: string): string {
  const raw = String(s || '')
  if (!raw || lang.value !== 'en') return raw
  let m: RegExpExecArray | null
  m = /^(\d+)\s*个运营商，(\d+)\s*个已配 Key$/.exec(raw)
  if (m) return `${m[1]} providers, ${m[2]} with keys`
  m = /^(\d+)\s*个$/.exec(raw)
  if (m) return `${m[1]}`
  return localizeServerMessage(raw)
}

/** doctor 面板的检查项名称 */
const DOCTOR_NAMES: Record<string, string> = {
  '运营商配置': 'Providers',
  '默认模型': 'Default model',
  '权限模式': 'Permission mode',
  'MCP 服务器': 'MCP servers',
  'Hooks': 'Hooks',
  'Skills': 'Skills',
  '数据目录可写': 'Data directory writable',
  '工具链': 'Toolchain',
}

export function localizeDoctorName(s: string): string {
  const raw = String(s || '')
  if (!raw || lang.value !== 'en') return raw
  return DOCTOR_NAMES[raw] || localizeServerMessage(raw)
}
