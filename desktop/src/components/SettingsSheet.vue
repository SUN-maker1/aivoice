<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { state, ui, toast, theme, setTheme, type ThemeMode } from '../lib/state'
import {
  postConfig, closeSettings, withToken, apiHeaders, loadProviders, saveToken, openModelSheet,
  loadMcp, loadMcpPresets, saveMcpServer, importMcpServers, importMcpFromUrl, toggleMcpServer, reconnectMcpServer, delMcpServer,
  callMcpTool, loadBalance, loadBillingUsage, loadPrices, setPrice, clearPrice, refreshPrices, loadMarket,
  type McpServer, type McpPreset, type McpServerPayload, type BalanceRow, type BillingUsage, type PriceRow, type MarketMcpEntry,
} from '../lib/api'
import ExtSheet from './ExtSheet.vue'
import MemoryPanel from './MemoryPanel.vue'
import { enablePush, disablePush, pushReady } from '../lib/push'
import { stopSpeaking } from '../lib/tts'
import { SOUND_STYLES, soundStyle, setSoundStyle, soundVol, setSoundVol, playDoneSound, type SoundStyle } from '../lib/sound'
import { upd } from '../lib/updater'

const form = reactive({
  vision_model: '',
  system_prompt: '',
  temperature: 0.7,
  max_tokens: 0,
  coding_model: '',
  perm_mode: "default",
  asr_model: '',
  tts_model: '',
  tts_voice: 'alloy',
})

const saving = ref(false)


/* 设置页分段 Tab：助手 / 费用 / 通知 / 扩展(MCP) / 通用 */
type SettingsTab = 'assistant' | 'billing' | 'push' | 'mcp' | 'ext' | 'memory' | 'general' | 'version'
const tab = ref<SettingsTab>('assistant')
/* 页面式设置：左侧分组导航（Zed 风格），navQ 做标题过滤 */
const NAV: { title: string; items: { id: SettingsTab; label: string }[] }[] = [
  { title: '基础设置', items: [{ id: 'assistant', label: '助手与模型' }, { id: 'general', label: '通用与外观' }] },
  { title: '通知与扩展', items: [{ id: 'push', label: '通知推送' }, { id: 'mcp', label: 'MCP 扩展' }, { id: 'ext', label: '钩子与命令' }, { id: 'memory', label: '分层记忆' }] },
  { title: '数据与系统', items: [{ id: 'billing', label: '费用统计' }, { id: 'version', label: '版本更新' }] },
]
const navQ = ref('')
function navHit(label: string) {
  return !navQ.value.trim() || label.toLowerCase().includes(navQ.value.trim().toLowerCase())
}
const activeLabel = computed(() => NAV.flatMap((g) => g.items).find((i) => i.id === tab.value)?.label || '')

/* ---- 工具调用自检：验证「当前模型能不能真的调工具」 ---- */
const diagBusy = ref(false)
const diagOk = ref<null | boolean>(null)
const diagText = ref('')
async function runDiag() {
  if (diagBusy.value) return
  diagBusy.value = true
  diagOk.value = null
  diagText.value = '正在让模型调用一次测试工具…'
  try {
    const res = await fetch(withToken('/api/diag/tools'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: state.cfg.model || '' }),
    })
    const j = await res.json()
    if (j.ok) {
      diagOk.value = true
      diagText.value = `通过：${j.model} 能正常发起工具调用（${j.ms}ms）。改代码能力正常。`
    } else {
      diagOk.value = false
      diagText.value = `${j.error || '检测失败'}${j.detail ? '：' + String(j.detail).slice(0, 160) : ''}`
    }
  } catch (e: any) {
    diagOk.value = false
    diagText.value = '检测请求失败：' + (e?.message || '')
  } finally {
    diagBusy.value = false
  }
}

/* ---- 版本更新面板 ---- */
const appVer = ref('')
const verBusy = ref(false)
const verLatest = ref('')
const verNote = ref('')
const fmtSpeed = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`)
const verStatusLine = computed(() => {
  if (verBusy.value) return '正在检查更新…'
  if (upd.status === 'installing') return '正在退出并安装更新，完成后会自动重新打开…'
  if (verNote.value.startsWith('检查失败') || verNote.value.startsWith('检查超时')) return verNote.value
  if (upd.status === 'downloading' && upd.stage) return `${upd.stage}… ${upd.percent}%`
  if (upd.status === 'available') return `发现完整更新 v${upd.version}：点「完整更新」下载`
  if (upd.status === 'downloading')
    return `完整更新包下载中… ${upd.percent}%${upd.speed ? ` · ${fmtSpeed(upd.speed)}` : ''}`
  if (upd.status === 'ready') return `完整更新已就绪：点「重启并安装」`
  return verNote.value
})
function verNewer(next: string) {
  const a = (appVer.value || '0').split('.').map((n) => parseInt(n) || 0)
  const b = (next || '0').split('.').map((n) => parseInt(n) || 0)
  for (let i = 0; i < 3; i++) {
    if ((b[i] || 0) > (a[i] || 0)) return true
    if ((b[i] || 0) < (a[i] || 0)) return false
  }
  return false
}
async function checkNow() {
  const api = (window as any).aivoiceShell
  if (!api?.checkUpdate) {
    verNote.value = '网页 / 源码模式没有自动更新，仅安装版生效'
    return
  }
  verBusy.value = true
  verNote.value = '正在检查更新…'
  try {
    const [r] = await Promise.all([
      Promise.race([
        // force=true：主进程丢弃启动时的缓存快照，真的去请求一次更新源
        api.checkUpdate(true),
        new Promise((resolve) => setTimeout(() => resolve({ error: '检查超时（15 秒无响应）' }), 15000)),
      ]),
    ])
    if (!r || r.error) {
      verLatest.value = ''
      const reason = (r && r.error) || '网络不可达'
      verNote.value = `检查失败：${reason}`
    } else if (verNewer(r.version)) {
      verLatest.value = r.version
      verNote.value = ''
      // 关键：手动检查也必须把状态机推进到 available，否则「完整更新」按钮不出现，
      // 用户看到的就是「点了检查更新没反应」。
      upd.version = r.version
      if (upd.status !== 'downloading' && upd.status !== 'ready') upd.status = 'available'
    } else {
      verLatest.value = r.version
      verNote.value = '已是最新版本 ✓'
      if (upd.status === 'available' && upd.version !== r.version) {
        upd.status = 'idle'
        upd.version = ''
      }
    }
  } catch {
    verNote.value = '检查失败'
  } finally {
    verBusy.value = false
  }
}
async function downloadNow() {
  const api = (window as any).aivoiceShell
  if (!api?.downloadUpdate) return
  // 立即切到下载态：隐藏「重启并安装」，防止下载中误点安装（旧包引用已作废）
  upd.status = 'downloading'
  upd.percent = 0
  upd.stage = '正在连接更新源'
  const r = await api.downloadUpdate().catch(() => ({ ok: false, error: '下载失败' }))
  if (r && r.ok === false) {
    // 全部下载源都失败：退回「可下载」状态，按钮重新出现
    upd.status = 'available'
    toast('下载失败：' + (r.error || '网络问题'), 4200)
  }
}
function installNow() {
  // 先给用户明确反馈，再发 IPC；主进程也会延迟 1.2 秒退出，保证这条提示看得见。
  toast('正在退出并安装更新，完成后会自动重新打开…', 5000)
  setTimeout(() => {
    ;(window as any).aivoiceShell?.installUpdate?.()
  }, 400)
}
function openReleases() {
  // 主进程会把外链转交系统浏览器；下载页指向 Gitee（国内主下载源，直下整包）
  window.open('https://gitee.com/SUM11123/aimyapp/releases/latest', '_blank')
}
onMounted(async () => {
  try {
    appVer.value = (await (window as any).aivoiceShell?.appVersion?.()) || ''
  } catch {
    /* 非安装版拿不到版本号 */
  }
})


function fill() {
  const c = state.cfg
  form.vision_model = c.vision_model || ''
  form.system_prompt = c.system_prompt || ''
  form.temperature = c.temperature ?? 0.7
  form.max_tokens = c.max_tokens ?? 0
  form.coding_model = ((c as any).routing || {}).coding_model || ''
  form.perm_mode = String((c as any).perm_mode || "default")
  form.asr_model = c.asr_model || ''
  form.tts_model = c.tts_model || ''
  form.tts_voice = c.tts_voice || 'alloy'
}


watch(
  () => ui.settings,
  (open) => {
    if (open) {
      // 从插件中心等入口指定的初始页签（用一次就清）
      if (ui.settingsTab) {
        tab.value = ui.settingsTab as SettingsTab
        ui.settingsTab = ''
      }
      fill()
      loadJobs()
      refreshPushStatus()
      mcpPollLeft = 20
      loadPresets()
      refreshMcp()
    } else if (mcpPollTimer) {
      clearTimeout(mcpPollTimer)
      mcpPollTimer = null
    }
  },
)

// 切到「费用」页签时才去拉数据（要请求运营商接口，不必每次开设置都查一遍）
watch(tab, (t) => {
  if (t === 'billing' && ui.settings) refreshBilling()
  if (t === 'version' && !verLatest.value && !verBusy.value) checkNow()
})

function toggleTts() {
  state.speakOn = !state.speakOn
  if (!state.speakOn) stopSpeaking()
}

function toggleSound() {
  state.soundOn = !state.soundOn
  localStorage.setItem('aivoice.sound', state.soundOn ? '1' : '0')
}

function toggleMascot() {
  state.mascotOn = !state.mascotOn
  localStorage.setItem('aivoice.mascot', state.mascotOn ? '1' : '0')
}

/* ---- 完成音效风格与音量（点风格名试听） ---- */
const sndStyle = ref<SoundStyle>(soundStyle())
const sndVol = ref(Math.round(soundVol() * 100))
function pickSoundStyle(s: { id: SoundStyle; name: string }) {
  sndStyle.value = s.id
  setSoundStyle(s.id)
  if (state.soundOn) playDoneSound(s.id) // 试听
}
function onSndVol() {
  setSoundVol(sndVol.value / 100)
}

async function save() {
  saving.value = true
  try {
    const { ok, error } = await postConfig({
      vision_model: form.vision_model.trim(),
      system_prompt: form.system_prompt,
      temperature: Number(form.temperature),
      max_tokens: Number(form.max_tokens || 0),
      routing: { coding_model: form.coding_model.trim() },
      perm_mode: form.perm_mode || "default",
      asr_model: form.asr_model.trim(),
      tts_model: form.tts_model.trim(),
      tts_voice: form.tts_voice,
      tts_enabled: state.speakOn,
    })
    if (ok) toast('已保存')
    else toast('保存失败：' + (error || '').slice(0, 80), 3600)
    closeSettings()
  } catch (e: any) {
    toast('保存失败：' + e.message)
  } finally {
    saving.value = false
  }
}


/* ---------------- 访问口令 ---------------- */
/* ---------------- 访问口令 ---------------- */
function copyToken() {
  const t = state.cfg.access_token || ''
  if (!t) {
    toast('口令还没生成，保存设置后重试')
    return
  }
  navigator.clipboard
    .writeText(t)
    .then(() => toast('已复制口令'))
    .catch(() => toast('复制失败，请手动选择文本'))
}

/* ---------------- 配置迁移（换电脑用） ---------------- */
const importInput = ref<HTMLInputElement | null>(null)

async function exportConfig() {
  try {
    const res = await fetch(withToken('/api/config/export'), { cache: 'no-store', headers: apiHeaders() })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'aivoice-config-' + new Date().toISOString().slice(0, 10) + '.json'
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 3000)
    toast('已导出配置文件（内含密钥，请妥善保管）')
  } catch (e: any) {
    toast('导出失败：' + e.message)
  }
}

async function onImportFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const data = JSON.parse(await file.text())
    const res = await fetch(withToken('/api/config/import'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data),
    })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j?.ok) throw new Error(j?.error || 'HTTP ' + res.status)
    // 导入的配置带着旧电脑的口令，跟着切过去，这样两台设备口令一致、手机不用重输
    if (j.config?.access_token) saveToken(j.config.access_token)
    if (j.config) state.cfg = j.config
    fill()
    loadProviders()
    toast('配置已导入，密钥和模型都恢复了')
  } catch (e: any) {
    toast('导入失败：' + e.message)
  }
}

/* ---------------- MCP 扩展工具 ---------------- */
const mcpServers = ref<McpServer[]>([])
const mcpPresets = ref<McpPreset[]>([])
const mcpAddMode = ref<'preset' | 'json' | 'manual' | 'market'>('preset')
const mcpJson = ref('')
const mcpUrl = ref('')
const mcpImporting = ref(false)
const mcpSavingName = ref('')
const confirmDel = ref('')
const openLogs = reactive<Record<string, boolean>>({})
const mcpForm = reactive({
  editing: '',
  name: '',
  kind: 'stdio' as 'stdio' | 'http',
  command: '',
  args: '',
  env: '',
  url: '',
  headers: '',
})
const toolTest = reactive({ server: '', tool: '', desc: '', args: '', running: false, result: '', failed: false })
let mcpPollTimer: ReturnType<typeof setTimeout> | null = null
let mcpPollLeft = 20
let confirmTimer: ReturnType<typeof setTimeout> | null = null

const argsExample = '参数：JSON 数组 ["-y","包名","路径"]，或直接写一行'
const jsonExample =
  '{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}'
const toolArgsExample = '参数 JSON，如 {"path": "笔记.txt"}；没有参数就留空'

async function refreshMcp() {
  mcpServers.value = await loadMcp()
  if (mcpPollTimer) clearTimeout(mcpPollTimer)
  mcpPollTimer = null
  // 还有服务器在连接中：2 秒后再看一眼（最多 20 次），连上或失败就停
  if (ui.settings && mcpPollLeft > 0 && mcpServers.value.some((s) => s.status === 'starting' || s.connecting)) {
    mcpPollLeft -= 1
    mcpPollTimer = setTimeout(() => refreshMcp(), 2000)
  }
}

async function loadPresets() {
  mcpPresets.value = await loadMcpPresets()
}

function mcpStatusText(s: McpServer) {
  if (!s.enabled) return '已停用'
  if (s.status === 'running') return '运行中'
  if (s.status === 'starting' || s.connecting) return '连接中…'
  if (s.status === 'error') return '启动失败'
  return '未启动'
}

function hasServer(name: string) {
  return mcpServers.value.some((s) => s.name === name)
}

function mcpLog(s: McpServer) {
  return [...(s.log || []), ...(s.stderr || [])].join('\n') || '（暂无日志）'
}

/** 把「结果」翻译成一句人话：连上了 / 保存了但没连上 */
function reportSaved(j: { ok: boolean; error: string; replaced: boolean; tools: string[] }, name: string) {
  if (j.ok) toast(`${j.replaced ? '已更新' : '已接入'} ${name}（${j.tools.length} 个工具）`)
  else toast(`已保存 ${name}，但没连上：${j.error || '未知原因'}`, 5600)
}

async function addPreset(p: McpPreset) {
  if (hasServer(p.name)) return
  if (p.needs_key) {
    // 需要 Key：先把参数填进表单，让用户补上自己的 Key 再保存
    resetMcpForm()
    mcpAddMode.value = 'manual'
    mcpForm.name = p.name
    if (p.url) {
      mcpForm.kind = 'http'
      mcpForm.url = p.url
      mcpForm.headers = p.header_key ? `${p.header_key}: ${p.header_value_prefix || ''}` : ''
    } else {
      mcpForm.kind = 'stdio'
      mcpForm.command = p.command || 'npx'
      mcpForm.args = (p.args || []).join(' ')
      mcpForm.env = p.needs_key + '='
    }
    toast('参数已填好，补上你自己的 Key 再点「添加并连接」', 4200)
    return
  }
  mcpSavingName.value = p.name
  try {
    const j = await saveMcpServer({ name: p.name, command: p.command, args: p.args || [], env: p.env })
    reportSaved(j, p.name)
  } catch (e: any) {
    toast(e.message || '添加失败', 4200)
  } finally {
    mcpSavingName.value = ''
    mcpPollLeft = 20
    await refreshMcp()
  }
}

function resetMcpForm() {
  mcpForm.editing = ''
  mcpForm.name = ''
  mcpForm.kind = 'stdio'
  mcpForm.command = ''
  mcpForm.args = ''
  mcpForm.env = ''
  mcpForm.url = ''
  mcpForm.headers = ''
}

function startManual() {
  mcpAddMode.value = 'manual'
}

function editMcp(s: McpServer) {
  mcpAddMode.value = 'manual'
  mcpForm.editing = s.name
  mcpForm.name = s.name
  mcpForm.kind = s.transport
  mcpForm.command = s.command
  mcpForm.args = s.args.length ? JSON.stringify(s.args) : ''
  // 已有的密钥不回显：留空提交 = 保持原值
  mcpForm.env = (s.env_keys || []).map((k) => k + '=').join('\n')
  mcpForm.url = s.url
  mcpForm.headers = (s.header_keys || []).map((k) => k + ': ').join('\n')
}

/** 「KEY=值」或「Key: 值」每行一条，转成对象 */
function parseLines(text: string, sep: '=' | ':') {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const i = line.indexOf(sep)
    if (i <= 0) throw new Error(`有一行看不懂：${line.slice(0, 40)}（格式是 名字${sep}值）`)
    const k = line.slice(0, i).trim()
    if (k) out[k] = line.slice(i + 1).trim()
  }
  return out
}

async function submitMcp() {
  const name = mcpForm.name.trim()
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
    toast('名称只能用字母、数字、- 和 _（1-32 位）')
    return
  }
  mcpSavingName.value = name
  try {
    const payload: McpServerPayload = { name }
    if (mcpForm.kind === 'http') {
      payload.url = mcpForm.url.trim()
      payload.headers = parseLines(mcpForm.headers, ':')
    } else {
      payload.command = mcpForm.command.trim()
      payload.args = mcpForm.args.trim()
      payload.env = parseLines(mcpForm.env, '=')
    }
    const j = await saveMcpServer(payload)
    reportSaved(j, name)
    if (j.ok) resetMcpForm()
  } catch (e: any) {
    toast(e.message || '保存失败', 4200)
  } finally {
    mcpSavingName.value = ''
    mcpPollLeft = 20
    await refreshMcp()
  }
}

async function importMcp() {
  if (!mcpJson.value.trim()) {
    toast('先粘贴一段 MCP 配置 JSON')
    return
  }
  mcpImporting.value = true
  try {
    const j = await importMcpServers(mcpJson.value)
    const ok = j.results.filter((r) => r.ok)
    const bad = j.results.filter((r) => !r.ok)
    if (ok.length) {
      toast(`已接入：${ok.map((r) => `${r.name}（${r.tools} 个工具）`).join('、')}`, 4200)
      mcpJson.value = ''
    }
    if (bad.length) toast(bad.map((r) => `${r.name}：${r.error || '没连上'}`).join('；'), 6500)
  } catch (e: any) {
    toast(e.message || '导入失败', 5600)
  } finally {
    mcpImporting.value = false
    mcpPollLeft = 20
    await refreshMcp()
  }
}

/* ---- 市场导入：market_url 指向的在线索引（作者 Gitee 仓库，可随时编辑上架） ---- */
const mcpMkt = reactive({ loading: false, err: '', items: [] as MarketMcpEntry[] })

async function ensureMcpMarket() {
  if (mcpMkt.items.length || mcpMkt.loading) return
  mcpMkt.loading = true
  mcpMkt.err = ''
  try {
    const r = await loadMarket()
    mcpMkt.items = r.mcp || []
  } catch (e: any) {
    mcpMkt.err = e.message || '市场暂时不可用'
  } finally {
    mcpMkt.loading = false
  }
}

async function installMcpMkt(e: MarketMcpEntry) {
  mcpImporting.value = true
  try {
    const j = await importMcpServers(JSON.stringify(e.config))
    const ok = j.results.filter((r) => r.ok)
    const bad = j.results.filter((r) => !r.ok)
    if (ok.length) toast(`已接入：${ok.map((r) => `${r.name}（${r.tools} 个工具）`).join('、')}`, 4200)
    if (bad.length) toast(bad.map((r) => `${r.name}：${r.error || '没连上'}`).join('；'), 6500)
  } catch (err: any) {
    toast(err.message || '安装失败', 5600)
  } finally {
    mcpImporting.value = false
    mcpPollLeft = 20
    await refreshMcp()
  }
}

async function importMcpUrl() {
  if (!mcpUrl.value.trim()) {
    toast('先填配置文件的链接')
    return
  }
  mcpImporting.value = true
  try {
    const j = await importMcpFromUrl(mcpUrl.value.trim())
    const ok = j.results.filter((r) => r.ok)
    const bad = j.results.filter((r) => !r.ok)
    if (ok.length) {
      toast(`已接入：${ok.map((r) => `${r.name}（${r.tools} 个工具）`).join('、')}`, 4200)
      mcpUrl.value = ''
    }
    if (bad.length) toast(bad.map((r) => `${r.name}：${r.error || '没连上'}`).join('；'), 6500)
  } catch (e: any) {
    toast(e.message || '导入失败', 5600)
  } finally {
    mcpImporting.value = false
    mcpPollLeft = 20
    await refreshMcp()
  }
}

watch(mcpAddMode, (m) => {
  if (m === 'market') void ensureMcpMarket()
})

async function toggleMcp(s: McpServer) {
  try {
    const j = await toggleMcpServer(s.name)
    if (j.enabled && j.error) toast(`已启用，但没连上：${j.error}`, 5600)
    else if (j.ok) toast(j.enabled ? `${s.name} 已启用` : `${s.name} 已停用`)
    else toast(j.error || '操作失败')
  } catch (e: any) {
    toast(e.message || '操作失败')
  }
  mcpPollLeft = 20
  await refreshMcp()
}

async function reconnectMcp(s: McpServer) {
  toast(`正在重连 ${s.name}…`)
  try {
    const j = await reconnectMcpServer(s.name)
    if (j.ok) toast(`已重连，${j.tools.length} 个工具`)
    else toast(`重连失败：${j.error || '未知原因'}`, 5600)
  } catch (e: any) {
    toast(e.message || '重连失败', 4200)
  }
  mcpPollLeft = 20
  await refreshMcp()
}

/** 删除要点两下：第一下变成「确认删除」，3 秒内再点才真删 */
async function delMcp(s: McpServer) {
  const name = s.name
  if (confirmDel.value !== name) {
    confirmDel.value = name
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000)
    return
  }
  confirmDel.value = ''
  try {
    await delMcpServer(name)
    toast('已删除 ' + name)
  } catch (e: any) {
    toast(e.message || '删除失败')
  }
  if (mcpForm.editing === name) resetMcpForm()
  await refreshMcp()
}

function openToolTest(s: McpServer, t: { name: string; description: string }) {
  if (toolTest.server === s.name && toolTest.tool === t.name) {
    toolTest.server = ''
    return
  }
  toolTest.server = s.name
  toolTest.tool = t.name
  toolTest.desc = t.description
  toolTest.args = ''
  toolTest.result = ''
  toolTest.failed = false
}

async function runToolTest() {
  toolTest.running = true
  try {
    const j = await callMcpTool(toolTest.server, toolTest.tool, toolTest.args.trim())
    toolTest.failed = !j.ok
    toolTest.result = j.text || (j.images?.length ? `（返回 ${j.images.length} 张图片）` : '（执行完成，没有文本返回）')
  } catch (e: any) {
    toolTest.failed = true
    toolTest.result = e.message || '调用失败'
  } finally {
    toolTest.running = false
  }
}

/* ---------------- 费用与余额 ---------------- */
const balanceRows = ref<BalanceRow[]>([])
const balanceLoading = ref(false)
const billing = ref<BillingUsage | null>(null)
const priceRows = ref<PriceRow[]>([])
const priceDraft = reactive<Record<string, { in: string; cached_in: string; out: string }>>({})
const priceBusy = ref('')
const priceFilter = ref('')
const showAllPrices = ref(false)

const providerList = computed(() => (state.cfg.providers || []) as { id: string; name?: string }[])
/** 默认只列「有单价」或「用过」的模型，免得几十个模型铺满屏；可一键展开全部 */
const priceShown = computed(() => {
  const used = new Set((billing.value?.by_model || []).map((m) => m.model))
  const q = priceFilter.value.trim().toLowerCase()
  return priceRows.value.filter(
    (p) => (!q || p.model.toLowerCase().includes(q)) && (q || showAllPrices.value || p.in != null || used.has(p.model)),
  )
})

function fmtTok(n?: number | null) {
  const v = Number(n || 0)
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M'
  return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(v)
}
function fmtYuan(c?: number | null) {
  const v = Number(c || 0)
  return v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(4)
}
function balanceMain(r: BalanceRow) {
  if (r.kind === 'balance') return '¥' + Number(r.balance || 0).toFixed(2)
  if (r.kind === 'usage') return '已用 $' + Number(r.used || 0).toFixed(2)
  return r.kind === 'error' ? '查询失败' : '无法查询'
}

/** 最近 14 天每天的估算费用（没数据的日子补 0），用来画小柱状图 */
const last14 = computed(() => {
  const out: { day: string; cost: number; tokens: number }[] = []
  const now = new Date()
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const hit = billing.value?.by_day.find((x) => x.day === key)
    out.push({ day: key, cost: hit?.cost || 0, tokens: hit?.tokens || 0 })
  }
  return out
})
const last14Max = computed(() => Math.max(0.000001, ...last14.value.map((d) => d.cost)))
function barHeight(cost: number) {
  if (!cost) return 3
  return Math.max(8, Math.round((cost / last14Max.value) * 100))
}

/* ---------------- 日历热力图 ---------------- */
const usageView = ref<'bars' | 'cal'>('bars')
const cal = reactive({ y: new Date().getFullYear(), m: new Date().getMonth() + 1 })
const calUsage = ref<BillingUsage | null>(null)
const calLoading = ref(false)
const calAtLatest = computed(() => cal.y === new Date().getFullYear() && cal.m === new Date().getMonth() + 1)

async function loadCal() {
  calLoading.value = true
  try {
    const last = new Date(cal.y, cal.m, 0).getDate()
    const mm = String(cal.m).padStart(2, '0')
    calUsage.value = await loadBillingUsage(30, {
      start: `${cal.y}-${mm}-01`,
      end: `${cal.y}-${mm}-${String(last).padStart(2, '0')}`,
    })
  } finally {
    calLoading.value = false
  }
}

function calShift(delta: number) {
  let m = cal.m + delta
  let y = cal.y
  if (m < 1) { m = 12; y-- }
  if (m > 12) { m = 1; y++ }
  cal.y = y
  cal.m = m
  if (usageView.value === 'cal') loadCal()
}

watch(usageView, (v) => {
  if (v === 'cal' && !calUsage.value) loadCal()
})

const calCells = computed(() => {
  const byDay = new Map((calUsage.value?.by_day || []).map((d) => [d.day, d]))
  const daysInMonth = new Date(cal.y, cal.m, 0).getDate()
  const firstWd = (new Date(cal.y, cal.m - 1, 1).getDay() + 6) % 7 // 周一=0
  const maxTokens = Math.max(1, ...(calUsage.value?.by_day || []).map((d) => d.tokens || 0))
  const cells: { day: number; tokens: number; cost: number; requests: number; lv: number }[] = []
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${cal.y}-${String(cal.m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    const hit = byDay.get(key)
    const tokens = hit?.tokens || 0
    const lv = tokens <= 0 ? 0 : Math.min(4, 1 + Math.floor((tokens / maxTokens) * 4))
    cells.push({ day: d, tokens, cost: hit?.cost || 0, requests: hit?.requests || 0, lv })
  }
  return { blank: firstWd, cells }
})


async function refreshBalance() {
  balanceLoading.value = true
  try {
    balanceRows.value = await loadBalance()
  } finally {
    balanceLoading.value = false
  }
}

function syncPriceDraft() {
  for (const p of priceRows.value) {
    if (!priceDraft[p.model]) {
      priceDraft[p.model] = {
        in: p.in == null ? '' : String(p.in),
        cached_in: p.cached_in == null ? '' : String(p.cached_in),
        out: p.out == null ? '' : String(p.out),
      }
    }
  }
}

async function refreshBilling() {
  refreshBalance()
  billing.value = await loadBillingUsage(30)
  priceRows.value = await loadPrices()
  syncPriceDraft()
}

function replacePriceRow(row: PriceRow) {
  const i = priceRows.value.findIndex((x) => x.model === row.model)
  if (i >= 0) priceRows.value[i] = row
  delete priceDraft[row.model]
  syncPriceDraft()
}

async function savePrice(p: PriceRow) {
  const d = priceDraft[p.model]
  const pin = Number(d?.in)
  const pout = Number(d?.out)
  if (!d || d.in === '' || d.out === '' || !(pin >= 0) || !(pout >= 0)) {
    toast('输入和输出单价要填数字（元 / 百万 tokens）', 3600)
    return
  }
  priceBusy.value = p.model
  try {
    replacePriceRow(await setPrice(p.model, { in: pin, cached_in: d.cached_in === '' ? pin : Number(d.cached_in), out: pout }))
    toast('已保存 ' + p.model + ' 的单价')
  } catch (e: any) {
    toast(e.message || '保存失败', 3600)
  } finally {
    priceBusy.value = ''
  }
}

async function clearPriceRow(p: PriceRow) {
  priceBusy.value = p.model
  try {
    const row = await clearPrice(p.model)
    replacePriceRow(row)
    toast(row.in == null ? '已清除，这个模型暂不计价' : '已清除自填价，回到内置官方价')
  } catch (e: any) {
    toast(e.message || '操作失败', 3600)
  } finally {
    priceBusy.value = ''
  }
}

async function pullPrices(pid: string, name: string) {
  priceBusy.value = 'pull:' + pid
  try {
    const j = await refreshPrices(pid)
    if (j.ok) {
      toast(`已从 ${j.system || name} 拉取 ${j.updated?.length || 0} 个模型的单价`)
      priceRows.value = await loadPrices()
      syncPriceDraft()
    } else {
      toast(j.error || '这家没有公开价目接口', 5600)
    }
  } catch (e: any) {
    toast(e.message || '拉取失败', 5600)
  } finally {
    priceBusy.value = ''
  }
}

/* ---------------- 自动化任务 ---------------- */
const weekDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const jobs = ref<any[]>([])
const adding = ref(false)
const jobForm = reactive({ title: '', time: '08:30', repeat: 'daily', weekdays: [] as number[], ai: false })

async function loadJobs() {
  try {
    const res = await fetch(withToken('/api/jobs'))
    const j = await res.json()
    jobs.value = Array.isArray(j) ? j : []
  } catch {
    jobs.value = []
  }
}

async function addJob() {
  if (!jobForm.title.trim()) {
    toast('先填写任务内容')
    return
  }
  adding.value = true
  try {
    const res = await fetch(withToken('/api/jobs'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ...jobForm }),
    })
    const j = await res.json()
    if (!j.ok) {
      toast(j.error || '添加失败')
      return
    }
    jobs.value = j.jobs || []
    jobForm.title = ''
    toast('任务已添加')
  } catch (e: any) {
    toast('添加失败：' + e.message)
  } finally {
    adding.value = false
  }
}

async function delJob(id: string) {
  try {
    const res = await fetch(withToken('/api/jobs/' + id), { method: 'DELETE', headers: apiHeaders() })
    const j = await res.json()
    if (j?.ok) {
      jobs.value = j.jobs || []
      toast('已删除')
    } else {
      toast(j?.error || '删除失败')
    }
  } catch {
    toast('删除失败')
  }
}

async function toggleJob(j: any) {
  try {
    const res = await fetch(withToken(`/api/jobs/${j.id}/toggle`), { method: 'POST', headers: apiHeaders() })
    const r = await res.json()
    if (r?.ok) {
      const i = jobs.value.findIndex((x) => x.id === j.id)
      if (i >= 0) jobs.value[i] = { ...jobs.value[i], enabled: r.job.enabled, next_run: r.job.enabled ? jobs.value[i].next_run : '' }
      toast(r.job.enabled ? '任务已恢复' : '任务已暂停')
    } else {
      toast(r?.error || '操作失败')
    }
  } catch {
    toast('操作失败')
  }
}

/* ---------------- iPhone 通知推送（Web Push） ---------------- */
const pushEnabled = ref(false)
const pushSupported = ref(true)
const pushTesting = ref(false)

async function refreshPushStatus() {
  try {
    const st = await pushReady()
    pushEnabled.value = st.enabled
    pushSupported.value = st.supported && st.standalone
  } catch {
    pushEnabled.value = false
  }
}

async function togglePush() {
  pushTesting.value = true
  try {
    if (pushEnabled.value) {
      const r = await disablePush()
      if (r.ok) {
        pushEnabled.value = false
        toast('通知已关闭')
      } else {
        toast(r.error, 3600)
      }
    } else {
      const r = await enablePush()
      if (r.ok) {
        pushEnabled.value = true
        toast('通知已开启，iPhone 收得到')
      } else {
        toast(r.error, 4200)
      }
    }
  } finally {
    pushTesting.value = false
  }
}

async function testPush() {
  pushTesting.value = true
  try {
    const res = await fetch(withToken('/api/push_test'), { headers: apiHeaders() })
    const j = await res.json()
    if (j.ok) toast('已发送，看 iPhone 通知')
    else toast('推送失败：' + (j.error || ''), 4200)
  } catch (e: any) {
    toast('测试失败：' + e.message)
  } finally {
    pushTesting.value = false
  }
}

function toggleWeekday(w: number) {
  const i = jobForm.weekdays.indexOf(w)
  if (i >= 0) jobForm.weekdays.splice(i, 1)
  else jobForm.weekdays.push(w)
}

function repeatLabel(j: any) {
  if (j.repeat === 'daily') return '每天'
  if (j.repeat === 'weekly') return '每周 ' + (j.weekdays || []).map((w: number) => weekDays[w - 1]).join(' ')
  return '仅一次'
}

</script>

<template>
  <div id="settingsSheet" class="sheet page" :class="{ open: ui.settings }" :inert="!ui.settings">
  <aside class="set-nav">
    <button class="back-btn" @click="closeSettings">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
      返回工作区
    </button>
    <div class="nav-search"><input v-model="navQ" type="text" placeholder="搜索设置" /></div>
    <div class="nav-groups">
      <template v-for="g in NAV" :key="g.title">
        <div class="nav-group-title">{{ g.title }}</div>
        <button v-for="it in g.items" v-show="navHit(it.label)" :key="it.id" class="nav-item" :class="{ on: tab === it.id }" @click="tab = it.id">{{ it.label }}</button>
      </template>
    </div>
    <div class="nav-foot">SCODE<template v-if="appVer"> · v{{ appVer }}</template></div>
  </aside>
  <div class="set-main">
    <div class="set-main-head">
      <h2>{{ activeLabel }}</h2>
      <button v-show="tab === 'assistant'" class="save" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
    </div>

    <div class="sheet-body">

      <div v-show="tab === 'general'">
      <div class="section-title">外观</div>
      <div class="field">
        <label>主题</label>
        <div class="seg">
          <button
            v-for="o in ([['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] as [ThemeMode, string][])"
            :key="o[0]"
            :class="{ on: theme.mode === o[0] }"
            @click="setTheme(o[0])"
          >{{ o[1] }}</button>
        </div>
      </div>
      </div>

      <div v-show="tab === 'assistant'">
      <div class="section-title with-ops">
        <span>模型与运营商</span>
        <button class="mini-btn" @click="openModelSheet">打开管理</button>
      </div>
      <div class="field">
        <label>工具调用自检</label>
        <div class="diag-row">
          <button class="mini-btn" :disabled="diagBusy" @click="runDiag">
            {{ diagBusy ? '检测中…' : '测试当前模型' }}
          </button>
          <span class="diag-hint">改代码的前提：模型能发起 function calling</span>
        </div>
        <div v-if="diagText" class="diag-line" :class="diagOk === true ? 'ok' : diagOk === false ? 'bad' : ''">{{ diagText }}</div>
      </div>
      <div class="section-title">回答风格</div>
      <div class="field">
        <label>系统提示词</label>
        <textarea v-model="form.system_prompt" placeholder="你是一个简洁、友好的语音助手…"></textarea>
      </div>
      <div class="field">
        <label>温度 <span style="color: var(--txt)">{{ Number(form.temperature).toFixed(1) }}</span></label>
        <div class="range-row">
          <input v-model.number="form.temperature" type="range" min="0" max="2" step="0.1" />
        </div>
      </div>
      <div class="field">
        <label>最大输出 tokens</label>
        <input v-model.number="form.max_tokens" type="text" placeholder="0" inputmode="numeric" />
      </div>
      <div class="section-title">权限模式</div>
      <div class="field">
        <label>工具执行权限</label>
        <select v-model="form.perm_mode">
          <option value="default">默认（按工作区权限确认）</option>
          <option value="plan">计划模式（只读，先出方案）</option>
          <option value="auto">自动（安全操作放行）</option>
          <option value="bypass">完全放行（谨慎）</option>
        </select>
        <div class="hint">plan=只能读文件不能改；auto=新建文件自动放行；bypass=全部不确认。也可以让模型用 ws_plan 控制。</div>
      </div>
      <div class="section-title">模型路由</div>
      <div class="field">
        <label>编码模型（工作区会话自动切换）</label>
        <input v-model="form.coding_model" type="text" placeholder="留空 = 跟随当前选择的模型" autocapitalize="off" autocorrect="off" spellcheck="false" />
        <div class="hint">绑定工作区的对话自动改用这个模型并拉满思考强度，如 kimi-k2.7-code；留空则始终用当前选择的模型</div>
      </div>
      <div class="section-title">看图</div>
      <div class="field">
        <label>视觉模型（发图片时自动切换）</label>
        <input v-model="form.vision_model" type="text" placeholder="step-1o-turbo-vision" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </div>
      <div class="section-title">语音</div>
      <div class="field">
        <label>语音识别模型（/audio/transcriptions）</label>
        <input v-model="form.asr_model" type="text" placeholder="whisper-1" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </div>
      <div class="field">
        <label>语音合成模型（/audio/speech）</label>
        <input v-model="form.tts_model" type="text" placeholder="tts-1" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </div>
      <div class="field">
        <label>音色 ID</label>
        <input v-model="form.tts_voice" type="text" list="voiceList" placeholder="qingchunshaonv" autocapitalize="off" autocorrect="off" spellcheck="false" />
        <datalist id="voiceList">
          <option value="qingchunshaonv">清纯少女（阶跃）</option>
          <option value="elegantgentle-female">气质温婉（阶跃）</option>
          <option value="linjiajiejie">邻家姐姐（阶跃）</option>
          <option value="jilingshaonv">机灵少女（阶跃）</option>
          <option value="wenrounansheng">温柔男声（阶跃）</option>
          <option value="cixingnansheng">磁性男声（阶跃）</option>
          <option value="zhengpaiqingnian">正派青年（阶跃）</option>
          <option value="alloy">alloy（OpenAI）</option>
          <option value="nova">nova（OpenAI）</option>
          <option value="shimmer">shimmer（OpenAI）</option>
          <option value="echo">echo（OpenAI）</option>
        </datalist>
      </div>
      <div class="field">
        <div class="switch-row">
          <span>语音模式自动播报</span>
          <div class="switch" :class="{ on: state.speakOn }" @click="toggleTts"><i></i></div>
        </div>
      </div>
      <div class="field">
        <div class="switch-row">
          <span>免提连续对话</span>
          <div class="switch" :class="{ on: state.handsFree }" @click="state.handsFree = !state.handsFree"><i></i></div>
        </div>
      </div>
      <div class="field">
        <div class="switch-row">
          <span>回答完成音效</span>
          <div class="switch" :class="{ on: state.soundOn }" @click="toggleSound"><i></i></div>
        </div>
        <div class="set-row">
          <span>吉祥物浮球</span>
          <div class="switch" :class="{ on: state.mascotOn }" @click="toggleMascot"><i></i></div>
        </div>
        <template v-if="state.soundOn">
          <div class="snd-styles">
            <button
              v-for="s in SOUND_STYLES"
              :key="s.id"
              :class="{ on: sndStyle === s.id }"
              @click="pickSoundStyle(s)"
            >
              {{ s.name }}
            </button>
          </div>
          <div class="snd-vol">
            <span class="snd-vol-label">音量</span>
            <input type="range" min="5" max="100" :value="sndVol" @input="onSndVol" />
            <span class="snd-vol-num">{{ sndVol }}%</span>
          </div>
        </template>
      </div>
      </div>

      <div v-show="tab === 'billing'">
      <div class="section-title with-ops">
        <span>账户余额</span>
        <button class="mini-btn" :disabled="balanceLoading" @click="refreshBalance">{{ balanceLoading ? '查询中…' : '刷新' }}</button>
      </div>
      <div class="field">
        <div v-for="r in balanceRows" :key="r.provider_id" class="bill-row">
          <div class="bill-line">
            <span class="bill-name">{{ r.name }}</span>
            <b class="bill-val" :class="{ warn: r.kind === 'balance' && Number(r.balance) < 5, dim: r.kind === 'none' || r.kind === 'error' }">{{ balanceMain(r) }}</b>
          </div>
          <div v-if="r.detail || r.text" class="hint">{{ r.detail || r.text }}</div>
        </div>
        <div v-if="!balanceRows.length" class="hint">{{ balanceLoading ? '正在向运营商查询…' : '还没有配置运营商' }}</div>
      </div>

      <div class="section-title with-ops">
        <span>用量统计</span>
        <div class="seg" style="padding: 3px; gap: 2px; width: 150px">
          <button :class="{ on: usageView === 'bars' }" style="height: 28px; font-size: 12.5px" @click="usageView = 'bars'">柱状图</button>
          <button :class="{ on: usageView === 'cal' }" style="height: 28px; font-size: 12.5px" @click="usageView = 'cal'">日历</button>
        </div>
      </div>
      <div class="field">
        <div v-if="billing" class="usage-card">
          <div class="usage-big"><small>估算费用</small><b>¥{{ fmtYuan(billing.total.cost) }}</b></div>
          <div class="usage-grid">
            <div><b>{{ billing.total.requests }}</b><small>次请求</small></div>
            <div><b>{{ fmtTok(billing.total.prompt) }}</b><small>输入 tokens</small></div>
            <div><b>{{ fmtTok(billing.total.completion) }}</b><small>输出 tokens</small></div>
            <div><b>{{ fmtTok(billing.total.cached) }}</b><small>缓存命中</small></div>
          </div>
          <template v-if="usageView === 'bars'">
          <div class="bars">
            <div
              v-for="d in last14"
              :key="d.day"
              class="bar"
              :class="{ zero: !d.cost }"
              :style="{ height: barHeight(d.cost) + '%' }"
              :title="`${d.day}：¥${fmtYuan(d.cost)} · ${fmtTok(d.tokens)} tokens`"
            ></div>
          </div>
          <div class="bar-axis"><span>{{ last14[0]?.day.slice(5) }}</span><span>今天</span></div>
          </template>
          <template v-else>
          <div class="cal" :class="{ loading: calLoading }">
            <div class="cal-head">
              <button class="mini-btn" @click="calShift(-1)">‹</button>
              <b>{{ cal.y }} 年 {{ cal.m }} 月</b>
              <button class="mini-btn" :disabled="calAtLatest" @click="calShift(1)">›</button>
            </div>
            <div class="cal-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
            <div class="cal-grid">
              <span v-for="n in calCells.blank" :key="'b' + n"></span>
              <div
                v-for="cellData in calCells.cells"
                :key="cellData.day"
                class="cal-cell"
                :class="'lv' + cellData.lv"
                :title="`${cal.y}-${String(cal.m).padStart(2, '0')}-${String(cellData.day).padStart(2, '0')}：${fmtTok(cellData.tokens)} tokens · ¥${fmtYuan(cellData.cost)} · ${cellData.requests} 次`"
              >
                <b>{{ cellData.day }}</b>
                <small v-if="cellData.tokens">{{ fmtTok(cellData.tokens) }}</small>
              </div>
            </div>
            <div class="cal-foot">
              <span>颜色越深 = 当天 tokens 越多</span>
              <span v-if="calUsage">本月 {{ fmtTok(calUsage.total.prompt + calUsage.total.completion) }} tokens · ¥{{ fmtYuan(calUsage.total.cost) }}</span>
              <span v-else>读取中…</span>
            </div>
          </div>
          </template>

          <div v-if="billing.total.unpriced" class="hint">有 {{ billing.total.unpriced }} 次请求用的模型还没有单价，没算进费用。到下面的单价表里补上即可。</div>
        </div>
        <div v-else class="hint">还没有用量记录。从现在起每次回答结束，都会按运营商返回的 token 数估算费用。</div>
      </div>
      <div v-if="billing && billing.by_model.length" class="field">
        <label>按模型</label>
        <div v-for="m in billing.by_model" :key="m.model + '@' + m.provider" class="bill-row">
          <div class="bill-line">
            <span class="bill-name">{{ m.model }}</span>
            <b class="bill-val" :class="{ dim: !m.priced }">{{ m.priced ? '¥' + fmtYuan(m.cost) : '未计价' }}</b>
          </div>
          <div class="hint">{{ m.provider || '未知运营商' }} · {{ m.requests }} 次 · 输入 {{ fmtTok(m.prompt) }} / 输出 {{ fmtTok(m.completion) }}</div>
        </div>
      </div>

      <div class="section-title with-ops">
        <span>模型单价 <small class="sec-note">元 / 百万 tokens</small></span>
        <button class="mini-btn" @click="showAllPrices = !showAllPrices">{{ showAllPrices ? '只看常用的' : '显示全部' }}</button>
      </div>
      <div class="field">
        <div class="row" style="flex-wrap: wrap; gap: 6px">
          <button
            v-for="p in providerList"
            :key="p.id"
            class="mini-btn"
            :disabled="priceBusy === 'pull:' + p.id"
            @click="pullPrices(p.id, p.name || '')"
          >{{ priceBusy === 'pull:' + p.id ? '拉取中…' : '拉取 ' + (p.name || '站点') + ' 价目' }}</button>
        </div>
      </div>
      <div class="field">
        <input v-model="priceFilter" type="text" placeholder="搜模型名，如 step-5" autocapitalize="off" spellcheck="false" />
        <div class="price-list">
          <template v-for="p in priceShown" :key="p.model">
            <div v-if="priceDraft[p.model]" class="price-row">
              <div class="price-head">
                <span class="bill-name">{{ p.model }}</span>
                <span class="price-src">{{ p.source }}</span>
              </div>
              <div class="price-inputs">
                <span>输入<input v-model="priceDraft[p.model].in" type="text" inputmode="decimal" placeholder="—" /></span>
                <span>缓存命中<input v-model="priceDraft[p.model].cached_in" type="text" inputmode="decimal" placeholder="同输入" /></span>
                <span>输出<input v-model="priceDraft[p.model].out" type="text" inputmode="decimal" placeholder="—" /></span>
                <button class="mini-btn" :disabled="priceBusy === p.model" @click="savePrice(p)">保存</button>
                <button v-if="p.in != null && p.source !== '阶跃官方价目（2026-11-26）'" class="mini-btn" @click="clearPriceRow(p)">清除</button>
              </div>
            </div>
          </template>
          <div v-if="!priceShown.length" class="hint">没有匹配的模型。</div>
        </div>
      </div>
      </div>

      <div v-show="tab === 'mcp'">
      <div class="section-title">已接入的 MCP 服务器</div>
      <div class="field">
        <div v-if="!mcpServers.length" class="hint">还没有接入。</div>
        <div v-for="s in mcpServers" :key="s.name" class="mcp-card" :class="{ off: !s.enabled }">
          <div class="mcp-head">
            <i class="mcp-dot" :class="s.enabled ? (s.status === 'running' ? 'on' : s.status === 'error' ? 'bad' : 'wait') : 'off'"></i>
            <b>{{ s.name }}</b>
            <span class="mcp-tag">{{ s.transport === 'http' ? '远程' : '本机' }}</span>
            <span class="mcp-state">{{ mcpStatusText(s) }}<template v-if="s.tools.length"> · {{ s.tools.length }} 个工具</template></span>
            <div class="switch" :class="{ on: s.enabled }" @click="toggleMcp(s)"><i></i></div>
          </div>
          <div class="mcp-desc">{{ s.transport === 'http' ? s.url : s.desc }}</div>
          <div v-if="s.error" class="hint mcp-err">{{ s.error }}</div>
          <div v-if="s.tools.length" class="mcp-tools">
            <button
              v-for="t in s.tools"
              :key="t.name"
              class="mcp-chip"
              :class="{ on: toolTest.server === s.name && toolTest.tool === t.name, dim: s.status !== 'running' }"
              :disabled="s.status !== 'running'"
              @click="openToolTest(s, t)"
            >{{ t.name }}</button>
          </div>
          <div v-if="toolTest.server === s.name" class="mcp-test">
            <div class="hint"><b>{{ toolTest.tool }}</b> · {{ toolTest.desc || '（这个工具没有说明）' }}</div>
            <textarea v-model="toolTest.args" rows="3" :placeholder="toolArgsExample" autocapitalize="off" spellcheck="false"></textarea>
            <div class="row">
              <button class="mini-btn" :disabled="toolTest.running" @click="runToolTest">{{ toolTest.running ? '执行中…' : '运行' }}</button>
            </div>
            <pre v-if="toolTest.result" class="mcp-result" :class="{ err: toolTest.failed }">{{ toolTest.result }}</pre>
          </div>
          <div class="mcp-ops">
            <button class="mini-btn" @click="editMcp(s)">{{ mcpForm.editing === s.name ? '编辑中' : '编辑' }}</button>
            <button class="mini-btn" :disabled="!s.enabled || s.connecting" @click="reconnectMcp(s)">重连</button>
            <button class="mini-btn" @click="openLogs[s.name] = !openLogs[s.name]">日志</button>
            <button class="mini-btn danger" @click="delMcp(s)">{{ confirmDel === s.name ? '确认删除' : '删除' }}</button>
          </div>
          <pre v-if="openLogs[s.name]" class="mcp-log">{{ mcpLog(s) }}</pre>
        </div>
      </div>

      <div class="section-title">添加服务器</div>
      <div class="field">
        <div class="seg">
          <button :class="{ on: mcpAddMode === 'preset' }" @click="mcpAddMode = 'preset'">推荐</button>
          <button :class="{ on: mcpAddMode === 'market' }" @click="mcpAddMode = 'market'">市场</button>
          <button :class="{ on: mcpAddMode === 'json' }" @click="mcpAddMode = 'json'">粘贴 JSON</button>
          <button :class="{ on: mcpAddMode === 'manual' }" @click="startManual()">手动填写</button>
        </div>
      </div>

      <div v-if="mcpAddMode === 'preset'" class="field">
        <div v-for="p in mcpPresets" :key="p.id" class="preset-row">
          <div class="preset-txt">
            <b>{{ p.title }}</b>
            <small>{{ p.desc }}</small>
            <small v-if="p.needs_key" class="preset-key">需要你自己的 Key</small>
          </div>
          <button class="mini-btn" :disabled="hasServer(p.name) || mcpSavingName === p.name" @click="addPreset(p)">
            {{ hasServer(p.name) ? '已接入' : mcpSavingName === p.name ? '连接中…' : p.needs_key ? '去填写' : '添加' }}
          </button>
        </div>
      </div>

      <div v-if="mcpAddMode === 'market'" class="field">
        <div v-if="mcpMkt.loading" class="hint">读取市场…</div>
        <div v-else-if="mcpMkt.err" class="hint">
          {{ mcpMkt.err }}
          <button class="mini-btn" @click="mcpMkt.items = []; ensureMcpMarket()">重试</button>
        </div>
        <div v-else-if="!mcpMkt.items.length" class="hint">市场还没有上架服务器。</div>
        <div v-for="e in mcpMkt.items" :key="e.title" class="preset-row">
          <div class="preset-txt">
            <b>{{ e.title }}</b>
            <small>{{ e.desc }}</small>
          </div>
          <button class="mini-btn" :disabled="mcpImporting" @click="installMcpMkt(e)">
            {{ mcpImporting ? '连接中…' : '安装' }}
          </button>
        </div>
      </div>

      <div v-if="mcpAddMode === 'json'" class="field stack">
        <label>粘贴 MCP 配置</label>
        <textarea v-model="mcpJson" rows="7" :placeholder="jsonExample" autocapitalize="off" spellcheck="false"></textarea>
        <div class="row">
          <button class="mini-btn" :disabled="mcpImporting" @click="importMcp">{{ mcpImporting ? '连接中…' : '导入并连接' }}</button>
        </div>
        <div class="row" style="align-items: center; gap: 8px">
          <input v-model="mcpUrl" type="text" placeholder="或贴配置文件的链接（GitHub / Gitee 的 JSON 地址）" autocapitalize="off" spellcheck="false" style="flex: 1; min-width: 0" />
          <button class="mini-btn" :disabled="mcpImporting" @click="importMcpUrl">{{ mcpImporting ? '连接中…' : '链接导入' }}</button>
        </div>
      </div>

      <div v-if="mcpAddMode === 'manual'" class="field stack">
        <label>{{ mcpForm.editing ? '编辑 ' + mcpForm.editing : '手动填写' }}</label>
        <div class="seg">
          <button :class="{ on: mcpForm.kind === 'stdio' }" @click="mcpForm.kind = 'stdio'">本机程序</button>
          <button :class="{ on: mcpForm.kind === 'http' }" @click="mcpForm.kind = 'http'">远程网址</button>
        </div>
        <input v-model="mcpForm.name" type="text" placeholder="名称（字母/数字/-/_），如 files" :disabled="!!mcpForm.editing" autocapitalize="off" spellcheck="false" />
        <template v-if="mcpForm.kind === 'stdio'">
          <input v-model="mcpForm.command" type="text" placeholder="启动命令，如 npx、node、uvx 或完整路径" autocapitalize="off" spellcheck="false" />
          <textarea v-model="mcpForm.args" class="short" rows="2" :placeholder="argsExample" autocapitalize="off" spellcheck="false"></textarea>
          <textarea v-model="mcpForm.env" class="short" rows="2" placeholder="环境变量（可选），每行一个：KEY=值" autocapitalize="off" spellcheck="false"></textarea>
        </template>
        <template v-else>
          <input v-model="mcpForm.url" type="text" placeholder="https://…/mcp" autocapitalize="off" spellcheck="false" />
          <textarea v-model="mcpForm.headers" class="short" rows="2" placeholder="请求头（可选），每行一个：Authorization: Bearer 令牌" autocapitalize="off" spellcheck="false"></textarea>
        </template>
        <div class="row">
          <button class="mini-btn" :disabled="!!mcpSavingName" @click="submitMcp">{{ mcpSavingName ? '连接中…' : mcpForm.editing ? '保存修改' : '添加并连接' }}</button>
          <button v-if="mcpForm.editing" class="mini-btn" @click="resetMcpForm">取消</button>
        </div>
      </div>
      </div>

      <div v-show="tab === 'general'">
      <div class="section-title">访问口令</div>
      <div class="field">
        <label>本服务访问口令</label>
        <div class="row">
          <input :value="state.cfg.access_token || ''" readonly />
          <button class="mini-btn" @click="copyToken">复制</button>
        </div>
      </div>

      <div class="section-title">配置迁移（换电脑用）</div>
      <div class="field">
        <div class="row">
          <button class="mini-btn" @click="exportConfig">导出配置</button>
          <button class="mini-btn" @click="importInput?.click()">导入配置</button>
          <input ref="importInput" type="file" accept=".json,application/json" style="display: none" @change="onImportFile" />
        </div>
      </div>

      </div>

      <div v-show="tab === 'memory'"><MemoryPanel /></div>

      <div v-show="tab === 'ext'"><ExtSheet /></div>

      <div v-show="tab === 'push'">
      <div class="section-title">iPhone 通知推送</div>
      <div class="field">
        <div class="switch-row">
          <span>{{ pushEnabled ? '通知已开启（本设备）' : pushSupported ? '开启通知' : '需先添加到主屏幕' }}{{ state.cfg.push_count ? ` · 共 ${state.cfg.push_count} 台设备` : '' }}</span>
          <div class="switch" :class="{ on: pushEnabled }" @click="togglePush"><i></i></div>
        </div>
        <div class="row" style="margin-top: 8px">
          <button class="mini-btn" :disabled="pushTesting || !pushEnabled" @click="testPush">发送测试通知</button>
        </div>
      </div>

      <div class="section-title">自动化任务</div>
      <div class="field">
        <label>新建任务</label>
        <input v-model="jobForm.title" type="text" placeholder="内容：如 喝水 / 总结今日科技新闻" />
        <div class="row">
          <input v-model="jobForm.time" type="time" />
          <button class="mini-btn" :disabled="adding" @click="addJob">添加</button>
        </div>
        <div class="seg">
          <button :class="{ on: jobForm.repeat === 'daily' }" @click="jobForm.repeat = 'daily'">每天</button>
          <button :class="{ on: jobForm.repeat === 'weekly' }" @click="jobForm.repeat = 'weekly'">每周</button>
          <button :class="{ on: jobForm.repeat === 'once' }" @click="jobForm.repeat = 'once'">仅一次</button>
        </div>
        <div v-if="jobForm.repeat === 'weekly'" class="week-chips">
          <button v-for="(d, i) in weekDays" :key="d" :class="{ on: jobForm.weekdays.includes(i + 1) }" @click="toggleWeekday(i + 1)">{{ d }}</button>
        </div>
        <div class="switch-row">
          <span>AI 播报（到点让 AI 围绕内容生成一段播报再推）</span>
          <div class="switch" :class="{ on: jobForm.ai }" @click="jobForm.ai = !jobForm.ai"><i></i></div>
        </div>
      </div>
      <div v-if="jobs.length" class="field">
        <label>已有任务（{{ jobs.length }}）</label>
        <div v-for="j in jobs" :key="j.id" class="job-row">
          <span class="job-txt">
            {{ j.title }} · {{ j.time }} · {{ repeatLabel(j) }}
            <small v-if="j.enabled !== false && j.next_run" class="job-next">下次 {{ j.next_run }}</small>
            <small v-else class="job-next">已暂停</small>
          </span>
          <span class="job-ops">
            <button class="mini-btn" @click="toggleJob(j)">{{ j.enabled === false ? '继续' : '暂停' }}</button>
            <button class="mini-btn" @click="delJob(j.id)">删除</button>
          </span>
        </div>
      </div>
      <div v-else class="field">
        <div class="hint">还没有任务。</div>
      </div>
      </div>

      <div v-show="tab === 'version'">
      <div class="section-title">版本更新</div>
      <div class="field ver-card">
        <div class="ver-row"><span>当前版本</span><b>{{ appVer ? 'v' + appVer : '—' }}</b></div>
        <div class="ver-row"><span>最新版本</span><b>{{ verLatest ? 'v' + verLatest : '—' }}</b></div>
        <div class="ver-status">{{ verStatusLine }}</div>
        <div class="ver-bar" v-if="upd.status === 'downloading'"><i :style="{ width: upd.percent + '%' }"></i></div>
        <div class="row">
          <button class="ver-btn" :disabled="verBusy" @click="checkNow">{{ verBusy ? '检查中…' : '检查更新' }}</button>
          <button v-if="upd.status === 'available'" class="ver-btn" @click="downloadNow">完整更新 v{{ upd.version }}</button>
          <button v-if="upd.status === 'ready'" class="ver-btn primary" @click="installNow">重启并安装 v{{ upd.version }}</button>
          <button class="ver-btn" @click="openReleases">打开下载页</button>
        </div>
      </div>
      </div>
    </div>
  </div>
  </div>
</template>

<style scoped>
/* ---- 页面式设置：左导航 + 右内容（覆盖全局 .sheet 弹层样式） ---- */
#settingsSheet { position: fixed; inset: 0; width: auto; max-width: none; max-height: none; transform: none; border-radius: 0; border: none; box-shadow: none; flex-direction: row; }
#settingsSheet.open { transform: none; }
.set-nav { width: 236px; flex: none; background: var(--bg-soft); border-right: 1px solid var(--line); display: flex; flex-direction: column; padding: 14px 12px 10px; overflow-y: auto; }
.back-btn { display: flex; align-items: center; gap: 8px; width: 100%; height: 38px; padding: 0 12px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); color: var(--txt); font-size: 13.5px; cursor: pointer; }
.back-btn:hover { border-color: var(--accent); }
.nav-search { margin: 12px 0 4px; }
.nav-search input { width: 100%; height: 34px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); padding: 0 12px; font-size: 13px; outline: none; }
.nav-groups { flex: 1 1 auto; overflow-y: auto; margin-top: 4px; }
.nav-group-title { font-size: 11.5px; color: var(--txt-faint); padding: 12px 10px 6px; }
.nav-item { display: block; width: 100%; text-align: left; height: 36px; padding: 0 12px; border-radius: 9px; font-size: 13.5px; color: var(--txt-dim); cursor: pointer; border: none; background: transparent; margin-bottom: 2px; }
.nav-item:hover { background: var(--surface); color: var(--txt); }
.nav-item.on { background: var(--accent); color: #fff; font-weight: 600; }
.nav-foot { flex: none; padding: 10px 10px 2px; font-size: 12px; color: var(--txt-faint); }
.set-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; background: var(--bg); }
.set-main-head { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 12px 24px; border-bottom: 1px solid var(--line); }
.set-main-head h2 { font-size: 16px; font-weight: 650; }
#settingsSheet .set-main .sheet-body { flex: 1 1 auto; overflow-y: auto; padding: 18px 26px 46px; max-height: none; }
.ver-card { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; max-width: 540px; }
.ver-row { display: flex; justify-content: space-between; padding: 6px 0; font-size: 13.5px; color: var(--txt-dim); }
.ver-row b { color: var(--txt); font-weight: 600; }
.ver-status { margin: 10px 0 14px; font-size: 13px; color: var(--txt-dim); }
.ver-btn { height: 36px; padding: 0 16px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 13.5px; cursor: pointer; margin-right: 10px; }
.ver-btn.primary { background: var(--accent); color: #fff; border-color: var(--accent); font-weight: 600; }
.ver-btn:disabled { opacity: 0.6; cursor: default; }
.ver-bar { height: 8px; max-width: 540px; background: var(--line); border-radius: 6px; overflow: hidden; margin: 4px 0 10px; }
.ver-bar i { display: block; height: 100%; background: var(--accent); transition: width 0.3s; }

.tab-bar {
  display: flex;
  gap: 4px;
  padding: 0 0 12px;
  overflow-x: auto;
  scrollbar-width: none;
}
.tab-bar::-webkit-scrollbar {
  display: none;
}
.tab-bar button {
  flex: 1 0 auto;
  padding: 0 6px;
  white-space: nowrap;
  height: 34px;
  border-radius: 10px;
  font-size: 13.5px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.tab-bar button.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.job-next {
  display: block;
  font-size: 11px;
  color: var(--txt-faint);
}
.job-ops {
  display: flex;
  gap: 4px;
  flex: none;
}
.week-chips {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.week-chips button {
  padding: 5px 9px;
  border-radius: 9px;
  font-size: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--txt-dim);
}
.week-chips button.on {
  background: var(--accent);
  color: #fff;
}
.job-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 0;
  border-bottom: 1px solid var(--line);
}
.job-row:last-child {
  border-bottom: none;
}
.job-txt {
  font-size: 13px;
  color: var(--txt);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.seg {
  display: flex;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.seg button {
  flex: 1;
  min-width: 0;
  height: 34px;
  border-radius: 9px;
  font-size: 13.5px;
  color: var(--txt-dim);
  transition: background 0.18s, color 0.18s;
}
.seg button.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.seg button:active {
  transform: scale(0.97);
}

/* ---- 6 个页签：窄屏可横向滑动，不挤压文字 ---- */
.mini-btn {
  height: 30px;
}
.mini-btn:disabled {
  opacity: 0.45;
}
.mini-btn.danger {
  color: #e5534b;
}
.diag-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.diag-hint {
  font-size: 11.5px;
  color: var(--txt-faint);
}
.diag-line {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.05);
  border: 1px solid var(--line);
  word-break: break-word;
}
.diag-line.ok {
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.1);
  border-color: rgba(var(--accent-rgb), 0.24);
}
.diag-line.bad {
  color: var(--danger);
  background: rgba(var(--danger-rgb), 0.09);
  border-color: rgba(var(--danger-rgb), 0.22);
}

.section-title.with-ops {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.section-title.with-ops .mini-btn {
  text-transform: none;
  letter-spacing: 0;
}
.sec-note {
  font-size: 10.5px;
  letter-spacing: 0;
  text-transform: none;
  margin-left: 4px;
}
.hint.mcp-err {
  color: #e5534b;
}
/* 同一个 field 里叠放的输入框之间留出间距 */
.stack > input,
.stack > textarea {
  margin-bottom: 8px;
}
.stack > .row {
  margin-top: 4px;
}
.field .seg {
  margin-bottom: 10px;
}
.field textarea.short {
  min-height: 58px;
}

/* ---- 余额 / 用量 ---- */
.bill-row {
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
}
.bill-row:last-child {
  border-bottom: none;
}
.bill-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.bill-name {
  font-size: 13.5px;
  color: var(--txt);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bill-val {
  flex: none;
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}
.bill-val.warn {
  color: #e5a53c;
}
.bill-val.dim {
  color: var(--txt-faint);
  font-size: 13px;
  font-weight: 500;
}
.usage-card {
  padding: 14px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.usage-big {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 12px;
}
.usage-big small {
  font-size: 12px;
  color: var(--txt-dim);
}
.usage-big b {
  font-size: 26px;
  font-variant-numeric: tabular-nums;
}
.usage-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}
.usage-grid div {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.usage-grid b {
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.usage-grid small {
  font-size: 10.5px;
  color: var(--txt-faint);
}
.bars {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 48px;
  margin-top: 14px;
}
.bar {
  flex: 1;
  border-radius: 3px 3px 1px 1px;
  background: var(--accent);
  opacity: 0.85;
}
.bar.zero {
  background: var(--surface-3);
  opacity: 1;
}
.bar-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 10px;
  color: var(--txt-faint);
}
.price-list {
  margin-top: 10px;
  max-height: 440px;
  overflow-y: auto;
}
.price-row {
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
}
.price-row:last-child {
  border-bottom: none;
}
.price-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.price-src {
  flex: none;
  max-width: 55%;
  font-size: 10.5px;
  color: var(--txt-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.price-inputs {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  margin-top: 6px;
}
.price-inputs span {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.price-inputs input {
  width: 100%;
  min-width: 0;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 7px 8px;
  font-size: 13px;
  outline: none;
  font-variant-numeric: tabular-nums;
}
.price-inputs input:focus {
  border-color: var(--accent);
}

/* ---- MCP 服务器卡片 ---- */
.mcp-card {
  width: 100%;
  padding: 11px 12px;
  margin-bottom: 10px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.mcp-card.off {
  opacity: 0.62;
}
.mcp-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.mcp-head b {
  font-size: 14.5px;
  flex: none;
}
.mcp-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--txt-faint);
}
.mcp-dot.on {
  background: #3fb950;
  box-shadow: 0 0 0 3px rgba(63, 185, 80, 0.16);
}
.mcp-dot.wait {
  background: #e5a53c;
  animation: mcp-pulse 1.1s ease-in-out infinite;
}
.mcp-dot.bad {
  background: #e5534b;
}
@keyframes mcp-pulse {
  50% {
    opacity: 0.35;
  }
}
.mcp-tag {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-dim);
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 1px 6px;
}
.mcp-state {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--txt-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-desc {
  margin-top: 5px;
  font-size: 11px;
  color: var(--txt-faint);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.mcp-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
}
.mcp-chip {
  padding: 4px 9px;
  border-radius: 9px;
  font-size: 11.5px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--txt-dim);
  font-family: var(--font-mono);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-chip.on {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
}
.mcp-chip.dim {
  opacity: 0.55;
}
.mcp-test {
  margin-top: 8px;
}
.mcp-test textarea {
  min-height: 68px;
  font-size: 13px;
}
.mcp-test > .row {
  margin-top: 8px;
}
.mcp-result,
.mcp-log {
  margin-top: 8px;
  padding: 9px 10px;
  border-radius: 10px;
  background: var(--surface-2);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 220px;
  overflow-y: auto;
}
.mcp-result.err {
  color: #e5534b;
}
.mcp-log {
  color: var(--txt-dim);
}
.mcp-ops {
  display: flex;
  gap: 5px;
  margin-top: 9px;
}
.mcp-ops .mini-btn {
  flex: 1;
  padding: 0 6px;
}
.preset-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid var(--line);
}
.preset-row:last-child {
  border-bottom: none;
}
.preset-txt {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.preset-txt b {
  font-size: 13.5px;
}
.preset-txt small {
  font-size: 11.5px;
  color: var(--txt-faint);
  line-height: 1.45;
}
.preset-txt .preset-key {
  color: #e5a53c;
}
/* ---- 日历热力图 ---- */
.cal {
  margin-top: 12px;
}
.cal.loading {
  opacity: 0.6;
}
.cal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.cal-head b {
  font-size: 13.5px;
}
.cal-head .mini-btn {
  min-width: 34px;
  padding: 0 10px;
}
.cal-week {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 3px;
  margin-bottom: 3px;
}
.cal-week span {
  text-align: center;
  font-size: 10px;
  color: var(--txt-faint);
}
.cal-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 3px;
}
.cal-cell {
  aspect-ratio: 1;
  border-radius: 7px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  font-variant-numeric: tabular-nums;
  min-width: 0;
}
.cal-cell b {
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
}
.cal-cell small {
  font-size: 8.5px;
  line-height: 1;
  opacity: 0.85;
}
.cal-cell.lv0 {
  background: var(--surface-2);
  color: var(--txt-faint);
}
.cal-cell.lv1 {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--txt);
}
.cal-cell.lv2 {
  background: color-mix(in srgb, var(--accent) 38%, transparent);
  color: var(--txt);
}
.cal-cell.lv3 {
  background: color-mix(in srgb, var(--accent) 62%, transparent);
  color: #fff;
}
.cal-cell.lv4 {
  background: color-mix(in srgb, var(--accent) 92%, transparent);
  color: #fff;
}
.cal-foot {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  font-size: 10.5px;
  color: var(--txt-faint);
}

/* ---- 完成音效：风格选择 + 音量 ---- */
.snd-styles {
  display: flex;
  gap: 6px;
  margin-top: 10px;
}
.snd-styles button {
  flex: 1;
  height: 30px;
  border-radius: 9px;
  font-size: 12px;
  color: var(--txt-dim);
  border: 1px solid var(--line);
  background: var(--surface);
  transition: background 0.15s, color 0.15s;
}
.snd-styles button.on {
  background: var(--accent);
  color: #fff;
  border-color: var(--accent);
  font-weight: 600;
}
.snd-vol {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.snd-vol-label {
  font-size: 12px;
  color: var(--txt-dim);
}
.snd-vol input[type='range'] {
  flex: 1;
  accent-color: var(--accent);
}
.snd-vol-num {
  flex: none;
  width: 40px;
  text-align: right;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
</style>


