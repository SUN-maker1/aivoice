<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { state, ui, toast, theme, setTheme, type ThemeMode } from '../lib/state'
import {
  postConfig, closeSettings, withToken, apiHeaders, loadProviders, saveToken, openModelSheet,
  loadMcp, loadMcpPresets, saveMcpServer, importMcpServers, importMcpFromUrl, toggleMcpServer, reconnectMcpServer, delMcpServer,
  callMcpTool, loadBalance, loadBillingUsage, loadPrices, setPrice, clearPrice, refreshPrices, loadMarket,
  type McpServer, type McpPreset, type McpServerPayload, type BalanceRow, type BillingUsage, type PriceRow, type MarketMcpEntry,
} from '../lib/api'
import ExtSheet from './ExtSheet.vue'
import MemoryPanel from './MemoryPanel.vue'
import UiSheet from './ui/UiSheet.vue'
import UiSwitch from './ui/UiSwitch.vue'
import UiSegmented from './ui/UiSegmented.vue'
import UiSlider from './ui/UiSlider.vue'
import UiChip from './ui/UiChip.vue'
import UiField from './ui/UiField.vue'
import UiInput from './ui/UiInput.vue'
import UiTextarea from './ui/UiTextarea.vue'
import UiSelect from './ui/UiSelect.vue'
import UiTicker from './ui/UiTicker.vue'
import { enablePush, disablePush, pushReady } from '../lib/push'
import { stopSpeaking } from '../lib/tts'
import { SOUND_STYLES, soundStyle, setSoundStyle, soundVol, setSoundVol, playDoneSound, uiSound, uiSoundOn, setUiSoundOn, type SoundStyle } from '../lib/sound'
import { starPetVisible, starPetVariant, starPetTone, setStarPetVisible, setStarPetVariant, setStarPetTone, type StarVariant, type StarTone } from '../lib/starPet'

import { withThemeTransition } from '../lib/motion'
import { upd } from '../lib/updater'
import { lang, setLang, t, type Lang } from '../lib/i18n'
import { localizeServerMessage } from '../lib/serverText'
import { type CodexStatusInfo, normalizeEngineChoice, extractEngineChoice, isCodexRuntimeBusy, shouldPollCodexStatus, codexProgressPercent, formatRuntimeProgressText } from '../lib/codexEngine'

const form = reactive({
  cu_free_mode: false,
  cu_custom_instructions: '',
  system_prompt: '',
  temperature: 0.7,
  max_tokens: 0,
  coding_model: '',
  perm_mode: "default",
  sandbox_mode: "best_effort",
  asr_model: '',
  tts_model: '',
  tts_voice: 'alloy',
  process_style: 'flat',
})

const saving = ref(false)


/* 设置页分段 Tab：助手 / 费用 / 通知 / 扩展(MCP) / 通用 */
type SettingsTab = 'assistant' | 'billing' | 'push' | 'mcp' | 'ext' | 'memory' | 'general' | 'version'
const tab = ref<SettingsTab>('assistant')
const bodyEl = ref<HTMLElement | null>(null)
/* 页面式设置：左侧分组导航（Zed 风格），navQ 做标题过滤 */
const NAV = computed<{ title: string; items: { id: SettingsTab; label: string }[] }[]>(() => [
  { title: t('基础'), items: [{ id: 'assistant', label: t('助手与模型') }, { id: 'general', label: t('通用与外观') }] },
  { title: t('扩展'), items: [{ id: 'mcp', label: t('MCP 扩展') }, { id: 'ext', label: t('钩子与命令') }, { id: 'memory', label: t('分层记忆') }] },
  { title: t('系统'), items: [{ id: 'push', label: t('通知推送') }, { id: 'billing', label: t('费用统计') }, { id: 'version', label: t('版本更新') }] },
])
const navQ = ref('')
function navHit(label: string) {
  return !navQ.value.trim() || label.toLowerCase().includes(navQ.value.trim().toLowerCase())
}
const activeLabel = computed(() => NAV.value.flatMap((g) => g.items).find((i) => i.id === tab.value)?.label || '')

/* ---- 工具调用自检：验证「当前模型能不能真的调工具」 ---- */
const diagBusy = ref(false)
const diagOk = ref<null | boolean>(null)
const diagText = ref('')
async function runDiag() {
  if (diagBusy.value) return
  diagBusy.value = true
  diagOk.value = null
  diagText.value = t('正在让模型调用一次测试工具…')
  try {
    const res = await fetch(withToken('/api/diag/tools'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: state.cfg.model || '' }),
    })
    const j = await res.json()
    if (j.ok) {
      diagOk.value = true
      diagText.value = t('通过：{model} 能正常发起工具调用（{ms}ms）。改代码能力正常。', { model: String(j.model), ms: String(j.ms) })
    } else {
      diagOk.value = false
      diagText.value = `${j.error || t('检测失败')}${j.detail ? t('：{detail}', { detail: String(j.detail).slice(0, 160) }) : ''}`
    }
  } catch (e: any) {
    diagOk.value = false
    diagText.value = t('检测请求失败：') + (e?.message || '')
  } finally {
    diagBusy.value = false
  }
}

/* ---- 模型测速：冷首字 / 缓存命中后首字 / TPS / 缓存命中率 ---- */
const speedBusy = ref(false)
const speedOk = ref<null | boolean>(null)
const speedText = ref('')
const speedDetail = ref('')
async function runSpeed() {
  if (speedBusy.value) return
  speedBusy.value = true
  speedOk.value = null
  speedDetail.value = ''
  speedText.value = t('正在测速：发两次小请求，测冷启动首字、输出速度与提示缓存命中…')
  try {
    const res = await fetch(withToken('/api/speedtest'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: state.cfg.model || '' }),
    })
    const j = await res.json()
    if (j.ok) {
      speedOk.value = true
      const ttft = j.ttft_ms != null ? fmtMs(j.ttft_ms) : '—'
      const warm = j.warm_ttft_ms != null ? fmtMs(j.warm_ttft_ms) : '—'
      const tps = (j.decode_tps ?? j.tps) != null ? `${j.decode_tps ?? j.tps} tok/s` : '—'
      const hit = j.cache_hit_pct != null ? `${Number(j.cache_hit_pct).toFixed(0)}%` : t('上游未返回缓存字段')
      speedText.value = t('{model}：首字 {ttft}（缓存命中后 {warm}） · 生成速度 {tps} · 缓存命中 {hit}', { model: String(j.model), ttft, warm, tps, hit })
      speedDetail.value = t('输入 {p} tokens（命中 {c}），输出 {o} tokens，端到端 {tps} tok/s，总耗时 {total}{warm}', { p: String(j.prompt_tokens || 0), c: String(j.cached_tokens || 0), o: String(j.completion_tokens || 0), tps: String(j.tps ?? '—'), total: fmtMs(j.total_ms || 0), warm: j.warm_ok === false ? t('；第二次请求失败：{err}', { err: j.warm_error || '' }) : '' })
    } else {
      speedOk.value = false
      speedText.value = `${j.error || t('测速失败')}${j.detail ? t('：{detail}', { detail: String(j.detail).slice(0, 160) }) : ''}`
    }
  } catch (e: any) {
    speedOk.value = false
    speedText.value = t('测速请求失败：') + (e?.message || '')
  } finally {
    speedBusy.value = false
  }
}

/* ---- 版本更新面板 ---- */
const appVer = ref('')
const verBusy = ref(false)
const verLatest = ref('')
const verNote = ref('')
const fmtSpeed = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`)
const verStatusLine = computed(() => {
  if (verBusy.value) return t('正在检查更新…')
  if (upd.status === 'installing') return t('正在退出并安装更新，完成后会自动重新打开…')
  if (verNote.value.startsWith(t('检查失败')) || verNote.value.startsWith(t('检查超时'))) return verNote.value
  if (upd.status === 'downloading' && upd.stage) return `${upd.stage}… ${upd.percent}%`
  if (upd.status === 'available') return t('发现完整更新 v{version}：点「完整更新」下载', { version: String(upd.version || '') })
  if (upd.status === 'downloading')
    return t('完整更新包下载中… {percent}%{speed}', { percent: String(upd.percent), speed: upd.speed ? ` · ${fmtSpeed(upd.speed)}` : '' })
  if (upd.status === 'ready') return t('完整更新已就绪：点「重启并安装」')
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
    verNote.value = t('网页 / 源码模式没有自动更新，仅安装版生效')
    return
  }
  verBusy.value = true
  verNote.value = t('正在检查更新…')
  try {
    const [r] = await Promise.all([
      Promise.race([
        // force=true：主进程丢弃启动时的缓存快照，真的去请求一次更新源
        api.checkUpdate(true),
        new Promise((resolve) => setTimeout(() => resolve({ error: t('检查超时（15 秒无响应）') }), 15000)),
      ]),
    ])
    if (!r || r.error) {
      verLatest.value = ''
      const reason = (r && r.error) || t('网络不可达')
      verNote.value = t('检查失败：{reason}', { reason: String(reason) })
    } else if (verNewer(r.version)) {
      verLatest.value = r.version
      verNote.value = ''
      // 关键：手动检查也必须把状态机推进到 available，否则「完整更新」按钮不出现，
      // 用户看到的就是「点了检查更新没反应」。
      upd.version = r.version
      upd.notes = r.notes || ''
      upd.date = r.date || ''
      if (upd.status !== 'downloading' && upd.status !== 'ready') upd.status = 'available'
    } else {
      verLatest.value = r.version
      verNote.value = t('已是最新版本 ✓')
      if (upd.status === 'available' && upd.version !== r.version) {
        upd.status = 'idle'
        upd.version = ''
      }
    }
  } catch {
    verNote.value = t('检查失败')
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
  upd.stage = t('正在连接更新源')
  const r = await api.downloadUpdate().catch(() => ({ ok: false, error: t('下载失败') }))
  if (r && r.ok === false) {
    // 全部下载源都失败：退回「可下载」状态，按钮重新出现
    upd.status = 'available'
    toast(t('下载失败：') + (r.error || t('网络问题')), 4200)
  }
}
function installNow() {
  // 先给用户明确反馈，再发 IPC；主进程也会延迟 1.2 秒退出，保证这条提示看得见。
  toast(t('正在退出并安装更新，完成后会自动重新打开…'), 5000)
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
  form.cu_free_mode = (c as any).cu_free_mode === true
  form.cu_custom_instructions = String((c as any).cu_custom_instructions || '')
  form.system_prompt = c.system_prompt || ''
  form.temperature = c.temperature ?? 0.7
  form.max_tokens = c.max_tokens ?? 0
  form.coding_model = ((c as any).routing || {}).coding_model || ''
  form.perm_mode = String((c as any).perm_mode || "default")
  form.sandbox_mode = String((c as any).sandbox_mode || "best_effort")
  form.asr_model = c.asr_model || ''
  form.tts_model = c.tts_model || ''
  form.tts_voice = c.tts_voice || 'alloy'
  // 只保留平铺一种：老配置里的 hidden/grouped/collapsed 一律按 flat 打开，保存后写回 flat
  form.process_style = 'flat'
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
      cxEngineChoice.value = normalizeEngineChoice((state.cfg as any).agent_engine)
      refreshCodexStatus()
      nextTick(() => { if (bodyEl.value) bodyEl.value.scrollTop = 0 })
    } else {
      if (mcpPollTimer) {
        clearTimeout(mcpPollTimer)
        mcpPollTimer = null
      }
      clearCxTimer()
    }
  },
)

/* ---- 执行内核（Codex Rust 引擎灰度开关）：独立于大表单保存，只提交 agent_engine 单字段 ----
   非主身份只读（后端 /api/config 与 /api/codex/runtime/install 均有 isMasterRequest 硬校验）；
   开启时若无运行时在后台自动下载，下载期间对话由桥自动回落原引擎，绝不影响现有功能。 */
const cxStatus = ref<CodexStatusInfo | null>(null)
const cxEngineChoice = ref<'legacy' | 'codex-rs'>('legacy')
const cxSwitching = ref(false)
const cxMsg = ref('')
let cxTimer: ReturnType<typeof setTimeout> | null = null
let cxWasBusy = false

function clearCxTimer() {
  if (cxTimer) {
    clearTimeout(cxTimer)
    cxTimer = null
  }
}

async function refreshCodexStatus() {
  clearCxTimer()
  try {
    const r = await fetch(withToken('/api/codex/status'), { headers: apiHeaders() })
    if (!r.ok) return
    const j = (await r.json()) as CodexStatusInfo
    const prevBusy = cxWasBusy
    cxStatus.value = j
    const busyNow = isCodexRuntimeBusy(j)
    cxWasBusy = busyNow
    if (!cxSwitching.value) cxEngineChoice.value = normalizeEngineChoice(j.engine)
    if (prevBusy && !busyNow) {
      if (j.binaryAvailable) toast(t('Codex 运行时已就绪，下一次对话启用'))
      else if (j.runtime?.phase === 'error') toast(t('Codex 运行时下载未完成，对话继续使用默认引擎'), 3600)
    }
    if (shouldPollCodexStatus(j)) {
      cxTimer = setTimeout(() => { void refreshCodexStatus() }, 1500)
    }
  } catch { /* 状态查询失败不影响设置页其它功能 */ }
}

async function onChangeCodexEngine(evOrVal: unknown) {
  const next = extractEngineChoice(evOrVal)
  cxEngineChoice.value = next
  if (cxSwitching.value) return
  if (cxStatus.value && !cxStatus.value.canSwitch) {
    toast(t('仅主口令设备可切换执行内核'), 3600)
    cxEngineChoice.value = normalizeEngineChoice(cxStatus.value.engine)
    return
  }
  cxSwitching.value = true
  try {
    if (next === 'codex-rs' && !cxStatus.value?.binaryAvailable && cxStatus.value?.autoDownloadSupported !== false) {
      try {
        const r = await fetch(withToken('/api/codex/runtime/install'), {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: '{}',
        })
        const j = await r.json().catch(() => ({} as any))
        if (!r.ok || !j?.ok) cxMsg.value = String(j?.error || '运行时下载触发未成功')
      } catch { /* 下载触发失败也不阻断开关，桥会自动回落 */ }
    }
    const res = await postConfig({ agent_engine: next })
    if (!res.ok) {
      cxEngineChoice.value = normalizeEngineChoice(cxStatus.value?.engine)
      cxMsg.value = res.error || t('切换失败')
      toast(t('切换失败：') + (res.error || '').slice(0, 60), 3600)
      return
    }
    cxMsg.value = next === 'codex-rs'
      ? (cxStatus.value?.binaryAvailable
          ? t('已开启 Codex 内核，下一次对话生效（桌面操控与语音仍走原引擎）')
          : t('已开启；官方运行时在后台下载中，完成前对话自动走默认引擎'))
      : t('已恢复默认引擎，下一次对话生效')
    toast(cxMsg.value, 3600)
    await refreshCodexStatus()
  } catch (e: any) {
    cxMsg.value = String(e?.message || e)
    toast(cxMsg.value, 3600)
  } finally {
    cxSwitching.value = false
  }
}

onUnmounted(() => clearCxTimer())

// Custom instructions 自动保存（600ms 防抖；内容与 state.cfg 一致时跳过防循环）
let ciAutoTimer: ReturnType<typeof setTimeout> | null = null
watch(() => form.cu_custom_instructions, (val) => {
  if (!ui.settings) return
  if (String(val || '').trim() === String((state.cfg as any)?.cu_custom_instructions || '').trim()) return
  if (ciAutoTimer) clearTimeout(ciAutoTimer)
  ciAutoTimer = setTimeout(() => {
    ciAutoTimer = null
    postConfig({ cu_custom_instructions: String(val || '').slice(0, 4000) }).catch(() => {})
  }, 600)
})

// 切到「费用」页签时才去拉数据（要请求运营商接口，不必每次开设置都查一遍）
watch(tab, (t) => {
  // 切换左侧分组时把右侧内容区滚回顶部：否则新分组沿用上一组滚动位置，看起来「视角没变」
  nextTick(() => { if (bodyEl.value) bodyEl.value.scrollTop = 0 })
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

const PET_VARIANT_OPTS: { value: StarVariant; label: string }[] = [
  { value: 'star4', label: t('settings.star4') },
  { value: 'burst8', label: t('settings.burst8') },
]
const PET_TONE_OPTS: { value: StarTone; label: string }[] = [
  { value: 'gemini', label: t('settings.gemini') },
  { value: 'claude', label: t('settings.claude') },
]

/* ---- 语音实验项（原在「+」工具菜单，挪进设置统一管） ---- */
function toggleRealtime() {
  state.realtimeMode = !state.realtimeMode
  localStorage.setItem('aivoice.rt', state.realtimeMode ? '1' : '0')
}
function toggleStreamAsr() {
  state.streamAsr = !state.streamAsr
  localStorage.setItem('aivoice.sasr', state.streamAsr ? '1' : '0')
}
function cycleVoiceLen() {
  state.voiceLen = state.voiceLen === 'detail' ? 'short' : 'detail'
  localStorage.setItem('aivoice.voicelen', state.voiceLen)
}

/* ---- 完成音效风格与音量（点风格名试听） ---- */
const sndStyle = ref<SoundStyle>(soundStyle())
const sndVol = ref(Math.round(soundVol() * 100))
function pickSoundStyle(s: { id: SoundStyle; name: string }) {
  sndStyle.value = s.id
  setSoundStyle(s.id)
  if (state.soundOn) playDoneSound(s.id) // 试听
}
function onSndVol(v: number) {
  sndVol.value = v
  setSoundVol(v / 100)
}

/** 界面微音效开关：存 localStorage，打开时试听一声 */
const uiSoundEnabled = ref(uiSoundOn())
watch(uiSoundEnabled, (on) => {
  setUiSoundOn(on)
  if (on) uiSound('pop')
})

async function save() {  saving.value = true
  try {
    const { ok, error } = await postConfig({
      cu_free_mode: form.cu_free_mode,
      cu_custom_instructions: form.cu_custom_instructions,
      system_prompt: form.system_prompt,
      temperature: Number(form.temperature),
      max_tokens: Number(form.max_tokens || 0),
      routing: { coding_model: form.coding_model.trim() },
      perm_mode: form.perm_mode || "default",
      sandbox_mode: form.sandbox_mode || "best_effort",
      asr_model: form.asr_model.trim(),
      tts_model: form.tts_model.trim(),
      tts_voice: form.tts_voice,
      tts_enabled: state.speakOn,
      process_style: form.process_style,
    })
    if (ok) toast(t('已保存'))
    else toast(t('保存失败：') + (error || '').slice(0, 80), 3600)
    closeSettings()
  } catch (e: any) {
    toast(t('保存失败：') + e.message)
  } finally {
    saving.value = false
  }
}


/* ---------------- 访问口令 ---------------- */
/* ---------------- 访问口令 ---------------- */
function copyToken() {
  const tk = state.cfg.access_token || ''
  if (!tk) {
    toast(t('口令还没生成，保存设置后重试'))
    return
  }
  navigator.clipboard
    .writeText(tk)
    .then(() => toast(t('已复制口令')))
    .catch(() => toast(t('复制失败，请手动选择文本')))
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
    toast(t('已导出配置文件（内含密钥，请妥善保管）'))
  } catch (e: any) {
    toast(t('导出失败：') + e.message)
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
    toast(t('配置已导入，密钥和模型都恢复了'))
  } catch (e: any) {
    toast(t('导入失败：') + e.message)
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
// 带网址的占位符要从脚本传：模板里组件属性值含 // 时，vue-tsc 生成的类型检查代码会被当成注释而报错
const MCP_URL_PH = 'https://…/mcp'
let mcpPollTimer: ReturnType<typeof setTimeout> | null = null
let mcpPollLeft = 20
let confirmTimer: ReturnType<typeof setTimeout> | null = null

const argsExample = computed(() => t('参数：JSON 数组 ["-y","包名","路径"]，或直接写一行'))
const jsonExample =
  '{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}'
const toolArgsExample = computed(() => t('参数 JSON，如 {"path": "笔记.txt"}；没有参数就留空'))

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
  if (!s.enabled) return t('已停用')
  if (s.status === 'running') return t('运行中')
  if (s.status === 'starting' || s.connecting) return t('连接中…')
  if (s.status === 'error') return t('启动失败')
  return t('未启动')
}

function hasServer(name: string) {
  return mcpServers.value.some((s) => s.name === name)
}

function mcpLog(s: McpServer) {
  return [...(s.log || []), ...(s.stderr || [])].join('\n') || t('（暂无日志）')
}

/** 把「结果」翻译成一句人话：连上了 / 保存了但没连上 */
function reportSaved(j: { ok: boolean; connected?: boolean; error: string; replaced: boolean; tools: string[] }, name: string) {
  const n = (j.tools || []).length
  if (j.ok && j.connected !== false) toast(`${j.replaced ? t('已更新') : t('已接入')} ${name}${t('（{n} 个工具）', { n: String(n) })}`)
  else toast(`${t('已保存 {name}，但没连上：{err}', { name, err: j.error || t('未知原因') })}`, 5600)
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
    toast(t('参数已填好，补上你自己的 Key 再点「添加并连接」'), 4200)
    return
  }
  mcpSavingName.value = p.name
  try {
    const j = await saveMcpServer({ name: p.name, command: p.command, args: p.args || [], env: p.env })
    reportSaved(j, p.name)
  } catch (e: any) {
    toast(e.message || t('添加失败'), 4200)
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
    if (i <= 0) throw new Error(t('有一行看不懂：{line}（格式是 名字{sep}值）', { line: line.slice(0, 40), sep }))
    const k = line.slice(0, i).trim()
    if (k) out[k] = line.slice(i + 1).trim()
  }
  return out
}

async function submitMcp() {
  const name = mcpForm.name.trim()
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
    toast(t('名称只能用字母、数字、- 和 _（1-32 位）'))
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
    toast(e.message || t('保存失败'), 4200)
  } finally {
    mcpSavingName.value = ''
    mcpPollLeft = 20
    await refreshMcp()
  }
}

async function importMcp() {
  if (!mcpJson.value.trim()) {
    toast(t('先粘贴一段 MCP 配置 JSON'))
    return
  }
  mcpImporting.value = true
  try {
    const j = await importMcpServers(mcpJson.value)
    const ok = j.results.filter((r) => r.ok && r.connected !== false)
    const bad = j.results.filter((r) => !r.ok || r.connected === false)
    if (ok.length) {
      toast(t('已接入：{list}', { list: ok.map((r) => t('{name}（{n} 个工具）', { name: r.name, n: String(r.tools) })).join(t('、')) }), 4200)
      mcpJson.value = ''
    }
    if (bad.length) toast(bad.map((r) => t('{name}：{err}', { name: r.name, err: r.error || t('没连上') })).join(t('；')), 6500)
  } catch (e: any) {
    toast(e.message || t('导入失败'), 5600)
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
    mcpMkt.err = e.message || t('市场暂时不可用')
  } finally {
    mcpMkt.loading = false
  }
}

async function installMcpMkt(e: MarketMcpEntry) {
  mcpImporting.value = true
  try {
    const j = await importMcpServers(JSON.stringify(e.config))
    const ok = j.results.filter((r) => r.ok && r.connected !== false)
    const bad = j.results.filter((r) => !r.ok || r.connected === false)
    if (ok.length) toast(t('已接入：{list}', { list: ok.map((r) => t('{name}（{n} 个工具）', { name: r.name, n: String(r.tools) })).join(t('、')) }), 4200)
    if (bad.length) toast(bad.map((r) => t('{name}：{err}', { name: r.name, err: r.error || t('没连上') })).join(t('；')), 6500)
  } catch (err: any) {
    toast(err.message || t('安装失败'), 5600)
  } finally {
    mcpImporting.value = false
    mcpPollLeft = 20
    await refreshMcp()
  }
}

async function importMcpUrl() {
  if (!mcpUrl.value.trim()) {
    toast(t('先填配置文件的链接'))
    return
  }
  mcpImporting.value = true
  try {
    const j = await importMcpFromUrl(mcpUrl.value.trim())
    const ok = j.results.filter((r) => r.ok && r.connected !== false)
    const bad = j.results.filter((r) => !r.ok || r.connected === false)
    if (ok.length) {
      toast(t('已接入：{list}', { list: ok.map((r) => t('{name}（{n} 个工具）', { name: r.name, n: String(r.tools) })).join(t('、')) }), 4200)
      mcpUrl.value = ''
    }
    if (bad.length) toast(bad.map((r) => t('{name}：{err}', { name: r.name, err: r.error || t('没连上') })).join(t('；')), 6500)
  } catch (e: any) {
    toast(e.message || t('导入失败'), 5600)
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
    if (j.enabled && j.error) toast(t('已启用，但没连上：{err}', { err: String(j.error) }), 5600)
    else if (j.ok) toast(j.enabled ? t('{name} 已启用', { name: s.name }) : t('{name} 已停用', { name: s.name }))
    else toast(j.error || t('操作失败'))
  } catch (e: any) {
    toast(e.message || t('操作失败'))
  }
  mcpPollLeft = 20
  await refreshMcp()
}

async function reconnectMcp(s: McpServer) {
  toast(t('正在重连 {name}…', { name: s.name }))
  try {
    const j = await reconnectMcpServer(s.name)
    if (j.ok) toast(t('已重连，{n} 个工具', { n: String((j.tools || []).length) }))
    else toast(t('重连失败：{err}', { err: j.error || t('未知原因') }), 5600)
  } catch (e: any) {
    toast(e.message || t('重连失败'), 4200)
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
    toast(t('已删除 ') + name)
  } catch (e: any) {
    toast(e.message || t('删除失败'))
  }
  if (mcpForm.editing === name) resetMcpForm()
  await refreshMcp()
}

function openToolTest(s: McpServer, tl: { name: string; description: string }) {
  if (toolTest.server === s.name && toolTest.tool === tl.name) {
    toolTest.server = ''
    return
  }
  toolTest.server = s.name
  toolTest.tool = tl.name
  toolTest.desc = tl.description
  toolTest.args = ''
  toolTest.result = ''
  toolTest.failed = false
}

async function runToolTest() {
  toolTest.running = true
  try {
    const j = await callMcpTool(toolTest.server, toolTest.tool, toolTest.args.trim())
    toolTest.failed = !j.ok
    toolTest.result = j.text || (j.images?.length ? t('（返回 {n} 张图片）', { n: String(j.images.length) }) : t('（执行完成，没有文本返回）'))
  } catch (e: any) {
    toolTest.failed = true
    toolTest.result = e.message || t('调用失败')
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
function fmtMs(ms?: number | null) {
  const v = Number(ms || 0)
  if (!v) return '—'
  return v >= 1000 ? (v / 1000).toFixed(1) + 's' : Math.round(v) + 'ms'
}
function fmtClock(ts?: number | null) {
  const d = new Date(Number(ts || 0) * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function balanceMain(r: BalanceRow) {
  if (r.kind === 'balance') return '¥' + Number(r.balance || 0).toFixed(2)
  if (r.kind === 'usage') return t('已用 $') + Number(r.used || 0).toFixed(2)
  return r.kind === 'error' ? t('查询失败') : t('无法查询')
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
    toast(t('输入和输出单价要填数字（元 / 百万 tokens）'), 3600)
    return
  }
  priceBusy.value = p.model
  try {
    replacePriceRow(await setPrice(p.model, { in: pin, cached_in: d.cached_in === '' ? pin : Number(d.cached_in), out: pout }))
    toast(t('已保存 ') + p.model + t(' 的单价'))
  } catch (e: any) {
    toast(e.message || t('保存失败'), 3600)
  } finally {
    priceBusy.value = ''
  }
}

async function clearPriceRow(p: PriceRow) {
  priceBusy.value = p.model
  try {
    const row = await clearPrice(p.model)
    replacePriceRow(row)
    toast(row.in == null ? t('已清除，这个模型暂不计价') : t('已清除自填价，回到内置官方价'))
  } catch (e: any) {
    toast(e.message || t('操作失败'), 3600)
  } finally {
    priceBusy.value = ''
  }
}

async function pullPrices(pid: string, name: string) {
  priceBusy.value = 'pull:' + pid
  try {
    const j = await refreshPrices(pid)
    if (j.ok) {
      toast(t('已从 {src} 拉取 {n} 个模型的单价', { src: String(j.system || name), n: String(j.updated?.length || 0) }))
      priceRows.value = await loadPrices()
      syncPriceDraft()
    } else {
      toast(j.error || t('这家没有公开价目接口'), 5600)
    }
  } catch (e: any) {
    toast(e.message || t('拉取失败'), 5600)
  } finally {
    priceBusy.value = ''
  }
}

/* ---------------- 自动化任务 ---------------- */
const weekDays = computed(() => [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')])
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
    toast(t('先填写任务内容'))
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
      toast(j.error || t('添加失败'))
      return
    }
    jobs.value = j.jobs || []
    jobForm.title = ''
    toast(t('任务已添加'))
  } catch (e: any) {
    toast(t('添加失败：') + e.message)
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
      toast(t('已删除'))
    } else {
      toast(j?.error || t('删除失败'))
    }
  } catch {
    toast(t('删除失败'))
  }
}

async function toggleJob(j: any) {
  try {
    const res = await fetch(withToken(`/api/jobs/${j.id}/toggle`), { method: 'POST', headers: apiHeaders() })
    const r = await res.json()
    if (r?.ok) {
      const i = jobs.value.findIndex((x) => x.id === j.id)
      if (i >= 0) jobs.value[i] = { ...jobs.value[i], enabled: r.job.enabled, next_run: r.job.enabled ? jobs.value[i].next_run : '' }
      toast(r.job.enabled ? t('任务已恢复') : t('任务已暂停'))
    } else {
      toast(r?.error || t('操作失败'))
    }
  } catch {
    toast(t('操作失败'))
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
        toast(t('通知已关闭'))
      } else {
        toast(r.error, 3600)
      }
    } else {
      const r = await enablePush()
      if (r.ok) {
        pushEnabled.value = true
        toast(t('通知已开启，iPhone 收得到'))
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
    if (j.ok) toast(t('已发送，看 iPhone 通知'))
    else toast(t('推送失败：') + (j.error || ''), 4200)
  } catch (e: any) {
    toast(t('测试失败：') + e.message)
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
  if (j.repeat === 'daily') return t('每天')
  if (j.repeat === 'weekly') return t('每周 ') + (j.weekdays || []).map((w: number) => weekDays.value[w - 1]).join(' ')
  return t('仅一次')
}

/** 切主题：新主题从点击位置圆形扩散盖上去 */
function onThemePick(mode: ThemeMode) {
  withThemeTransition(() => setTheme(mode))
}

/* ---- 分段控件的选项（UiSegmented 用） ---- */
const THEME_OPTS = computed<{ value: ThemeMode; label: string }[]>(() => [
  { value: 'system', label: t('跟随系统') },
  { value: 'light', label: t('浅色') },
  { value: 'dark', label: t('深色') },
])
// 界面语言选项的标签始终用该语言自身书写（Language / 中文），切换时不随界面翻译
const LANG_OPTS: { value: Lang; label: string }[] = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
]
const USAGE_OPTS = computed<{ value: 'bars' | 'cal'; label: string }[]>(() => [
  { value: 'bars', label: t('柱状图') },
  { value: 'cal', label: t('日历') },
])
const MCP_ADD_OPTS = computed<{ value: 'preset' | 'market' | 'json' | 'manual'; label: string }[]>(() => [
  { value: 'preset', label: t('推荐') },
  { value: 'market', label: t('市场') },
  { value: 'json', label: t('粘贴 JSON') },
  { value: 'manual', label: t('手动填写') },
])
const MCP_KIND_OPTS = computed<{ value: 'stdio' | 'http'; label: string }[]>(() => [
  { value: 'stdio', label: t('本机程序') },
  { value: 'http', label: t('远程网址') },
])
const REPEAT_OPTS = computed(() => [
  { value: 'daily', label: t('每天') },
  { value: 'weekly', label: t('每周') },
  { value: 'once', label: t('仅一次') },
])
</script>

<template>
  <UiSheet id="settingsSheet" :open="ui.settings" class="page" bare :aria-label="t('设置')" @close="closeSettings">
  <aside class="set-nav">
    <button class="back-btn" @click="closeSettings">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
      {{ t('返回工作区') }}
    </button>
    <div class="nav-search"><UiInput v-model="navQ" :placeholder="t('搜索设置')" /></div>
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
      <button v-show="tab === 'assistant'" class="save" :disabled="saving" @click="save">{{ saving ? t('保存中…') : t('保存') }}</button>
    </div>

    <div ref="bodyEl" class="sheet-body">

      <div v-show="tab === 'general'">
      <div class="section-title">{{ t('外观') }}</div>
      <UiField :label="t('主题')">
        <UiSegmented :model-value="theme.mode" :options="THEME_OPTS" @update:model-value="onThemePick" />
      </UiField>
      <UiField :label="t('settings.language')">
        <UiSegmented :model-value="lang" :options="LANG_OPTS" @update:model-value="setLang" />
      </UiField>

      <div class="section-title">{{ t('settings.starPet') }}</div>
      <UiField>
        <div class="switch-row">
          <span>{{ t('settings.starPetShow') }}</span>
          <UiSwitch :model-value="starPetVisible" @update:model-value="setStarPetVisible" />
        </div>
        <template v-if="starPetVisible">
          <UiField :label="t('settings.starPetVariant')">
            <UiSegmented :model-value="starPetVariant" :options="PET_VARIANT_OPTS" @update:model-value="setStarPetVariant" />
          </UiField>
          <UiField :label="t('settings.starPetTone')">
            <UiSegmented :model-value="starPetTone" :options="PET_TONE_OPTS" @update:model-value="setStarPetTone" />
          </UiField>
        </template>
      </UiField>
      </div>

      <div v-show="tab === 'assistant'">
      <div class="section-title with-ops">
        <span>{{ t('模型与运营商') }}</span>
        <button class="mini-btn" @click="openModelSheet('list')">{{ t('打开管理') }}</button>
      </div>
      <UiField :label="t('工具调用自检')">
        <div class="diag-row">
          <button class="mini-btn" :disabled="diagBusy" @click="runDiag">
            {{ diagBusy ? t('检测中…') : t('测试当前模型') }}
          </button>
          <span class="diag-hint">{{ t('改代码的前提：模型能发起 function calling') }}</span>
        </div>
        <div v-if="diagText" class="diag-line" :class="diagOk === true ? 'ok' : diagOk === false ? 'bad' : ''">{{ diagText }}</div>
      </UiField>
      <UiField :label="t('模型速度测试')">
        <div class="diag-row">
          <button class="mini-btn" :disabled="speedBusy" @click="runSpeed">
            {{ speedBusy ? t('测速中…') : t('测当前模型速度') }}
          </button>
          <span class="diag-hint">{{ t('冷首字 / 生成速度 / 提示缓存命中') }}</span>
        </div>
        <div v-if="speedText" class="diag-line" :class="speedOk === true ? 'ok' : speedOk === false ? 'bad' : ''">{{ speedText }}</div>
        <div v-if="speedDetail" class="hint">{{ speedDetail }}</div>
      </UiField>
      <div class="section-title">{{ t('回答风格') }}</div>
      <UiField :label="t('系统提示词')">
        <UiTextarea v-model="form.system_prompt" :placeholder="t('你是一个简洁、友好的语音助手…')" />
      </UiField>
      <UiField>
        <template #label>{{ t('温度') }} <span style="color: var(--txt)">{{ Number(form.temperature).toFixed(1) }}</span></template>
        <div class="range-row">
          <UiSlider v-model="form.temperature" :min="0" :max="2" :step="0.1" :label="t('温度')" />
        </div>
      </UiField>
      <UiField :label="t('最大输出 tokens')">
        <UiInput v-model.number="form.max_tokens" placeholder="0" inputmode="numeric" />
      </UiField>
      <div class="section-title">{{ t('权限模式') }}</div>
      <UiField :label="t('工具执行权限')">
        <UiSelect v-model="form.perm_mode">
          <option value="default">{{ t('每次询问（Ask）') }}</option>
          <option value="plan">{{ t('计划模式（只读，先出方案）') }}</option>
          <option value="auto">{{ t('按需询问（Ask when needed）') }}</option>
          <option value="bypass">{{ t('从不询问（Never ask，危险命令也不拦）') }}</option>
        </UiSelect>
      </UiField>
      <UiField :label="t('命令沙箱')">
        <UiSelect v-model="form.sandbox_mode">
          <option value="off">{{ t('关闭（旧行为）') }}</option>
          <option value="best_effort">{{ t('进程级加固（推荐）') }}</option>
          <option value="strict">{{ t('严格 OS 隔离（无工具则拒绝执行）') }}</option>
        </UiSelect>
      </UiField>
      <div class="section-title">{{ t('执行内核（实验）') }}</div>
      <UiField :label="t('对话执行内核')">
        <UiSelect :model-value="cxEngineChoice" :disabled="cxSwitching || (cxStatus !== null && !cxStatus.canSwitch)" @update:model-value="onChangeCodexEngine">
          <option value="legacy">{{ t('默认引擎（稳定兼容，所有现有功能）') }}</option>
          <option value="codex-rs">{{ t('Codex 内核（OpenAI 原版 Rust 引擎，实验灰度）') }}</option>
        </UiSelect>
        <div class="hint">{{ t('默认引擎完全不变；选 Codex 内核时桌面操控与语音仍走原引擎。开启后若本机无运行时会后台自动下载官方组件（安装包体积不变），下载期间对话自动用默认引擎。') }}</div>
        <div v-if="cxStatus && !cxStatus.canSwitch" class="hint" style="color: #d97706">{{ t('当前设备不是主口令身份，仅可查看，不能修改执行内核。') }}</div>
        <div v-if="cxStatus" class="hint" style="margin-top: 4px">{{ formatRuntimeProgressText(cxStatus) }}</div>
        <div v-if="cxStatus && isCodexRuntimeBusy(cxStatus)" style="height: 4px; border-radius: 2px; background: rgba(128,128,128,0.22); overflow: hidden; margin-top: 6px">
          <div :style="{ width: codexProgressPercent(cxStatus) + '%', height: '100%', background: 'var(--accent, #4f8cff)', transition: 'width .25s' }"></div>
        </div>
        <div v-if="cxMsg" class="hint" style="margin-top: 4px">{{ cxMsg }}</div>
      </UiField>
      <div class="section-title">{{ t('模型路由') }}</div>
      <UiField :label="t('编码模型（工作区会话自动切换）')">
        <UiInput v-model="form.coding_model" :placeholder="t('留空 = 跟随当前选择的模型')" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </UiField>
      <UiField :label="t('纯模型模式（无模板）')">
        <UiSwitch v-model="form.cu_free_mode" />
        <div class="hint">{{ t('对齐 freefall / Skydive：关闭本地登录/验证码检测模板与操控纪律提示，「是否等待、何时交还人类」全由模型看画面自主决策；确认卡与人工接管等安全护栏保留。') }}</div>
      </UiField>
      <UiField :label="t('自定义习惯指令（Custom instructions）')">
        <textarea v-model="form.cu_custom_instructions" rows="3" maxlength="4000" style="width:100%;min-height:84px;padding:8px 10px;border-radius:8px;font-size:13px;line-height:1.5;resize:vertical;font-family:inherit" :placeholder="t('例如：发邮件优先用 Foxmail；导出文件默认存到 D:\\导出。留空即关闭。')" />
        <div class="hint">{{ t('由你亲手填写，修改后自动保存，每次桌面操控固定注入并优先于默认做法；软件不会在后台自动学习或生成经验卡。') }}</div>
      </UiField>
      <div class="section-title">{{ t('语音') }}</div>
      <UiField :label="t('语音识别模型（/audio/transcriptions）')">
        <UiInput v-model="form.asr_model" placeholder="whisper-1" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </UiField>
      <UiField :label="t('语音合成模型（/audio/speech）')">
        <UiInput v-model="form.tts_model" placeholder="tts-1" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </UiField>
      <UiField :label="t('音色 ID')">
        <UiInput v-model="form.tts_voice" list="voiceList" placeholder="qingchunshaonv" autocapitalize="off" autocorrect="off" spellcheck="false" />
        <datalist id="voiceList">
          <option value="qingchunshaonv">{{ t('清纯少女（阶跃）') }}</option>
          <option value="elegantgentle-female">{{ t('气质温婉（阶跃）') }}</option>
          <option value="linjiajiejie">{{ t('邻家姐姐（阶跃）') }}</option>
          <option value="jilingshaonv">{{ t('机灵少女（阶跃）') }}</option>
          <option value="wenrounansheng">{{ t('温柔男声（阶跃）') }}</option>
          <option value="cixingnansheng">{{ t('磁性男声（阶跃）') }}</option>
          <option value="zhengpaiqingnian">{{ t('正派青年（阶跃）') }}</option>
          <option value="alloy">alloy（OpenAI）</option>
          <option value="nova">nova（OpenAI）</option>
          <option value="shimmer">shimmer（OpenAI）</option>
          <option value="echo">echo（OpenAI）</option>
        </datalist>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('语音模式自动播报') }}</span>
          <UiSwitch :model-value="state.speakOn" @update:model-value="toggleTts" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('免提连续对话') }}</span>
          <UiSwitch v-model="state.handsFree" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('实时语音（全双工，可打断）') }}</span>
          <UiSwitch :model-value="state.realtimeMode" @update:model-value="toggleRealtime" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('流式识别（按住说话实时出字）') }}</span>
          <UiSwitch :model-value="state.streamAsr" @update:model-value="toggleStreamAsr" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('语音回答详细（约400字，关=简短120字）') }}</span>
          <UiSwitch :model-value="state.voiceLen === 'detail'" @update:model-value="cycleVoiceLen" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('界面微音效（弹层、开关、复制、提示）') }}</span>
          <UiSwitch v-model="uiSoundEnabled" />
        </div>
      </UiField>
      <UiField>
        <div class="switch-row">
          <span>{{ t('回答完成音效') }}</span>
          <UiSwitch :model-value="state.soundOn" @update:model-value="toggleSound" />
        </div>
        <template v-if="state.soundOn">
          <div class="snd-styles">
            <UiChip v-for="s in SOUND_STYLES" :key="s.id" block :active="sndStyle === s.id" @click="pickSoundStyle(s)">
              {{ s.name }}
            </UiChip>
          </div>
          <div class="snd-vol">
            <span class="snd-vol-label">{{ t('音量') }}</span>
            <UiSlider :model-value="sndVol" :min="5" :max="100" :label="t('音量')" @update:model-value="onSndVol" />
            <span class="snd-vol-num"><UiTicker :value="sndVol" />%</span>
          </div>
        </template>
      </UiField>
      </div>

      <div v-show="tab === 'billing'">
      <div class="section-title with-ops">
        <span>{{ t('账户余额') }}</span>
        <button class="mini-btn" :disabled="balanceLoading" @click="refreshBalance">{{ balanceLoading ? t('查询中…') : t('刷新') }}</button>
      </div>
      <UiField>
        <div v-for="r in balanceRows" :key="r.provider_id" class="bill-row">
          <div class="bill-line">
            <span class="bill-name">{{ r.name }}</span>
            <b class="bill-val" :class="{ warn: r.kind === 'balance' && Number(r.balance) < 5, dim: r.kind === 'none' || r.kind === 'error' }"><UiTicker :value="balanceMain(r)" /></b>
          </div>
          <div v-if="r.detail || r.text" class="hint">{{ r.detail || r.text }}</div>
        </div>
        <div v-if="!balanceRows.length" class="hint">{{ balanceLoading ? t('正在向运营商查询…') : t('还没有配置运营商') }}</div>
      </UiField>

      <div class="section-title with-ops">
        <span>{{ t('用量统计') }}</span>
        <UiSegmented v-model="usageView" :options="USAGE_OPTS" size="sm" style="width: 150px" />
      </div>
      <UiField>
        <div v-if="billing" class="usage-card">
          <div class="usage-big"><small>{{ t('估算费用') }}</small><b>¥{{ fmtYuan(billing.total.cost) }}</b></div>
          <div class="usage-grid">
            <div><b>{{ billing.total.requests }}</b><small>{{ t('次请求') }}</small></div>
            <div><b>{{ fmtTok(billing.total.prompt) }}</b><small>{{ t('输入 tokens') }}</small></div>
            <div><b>{{ fmtTok(billing.total.completion) }}</b><small>{{ t('输出 tokens') }}</small></div>
            <div><b>{{ fmtTok(billing.total.cached) }}</b><small>{{ t('缓存命中') }}</small></div>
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
          <div class="bar-axis"><span>{{ last14[0]?.day.slice(5) }}</span><span>{{ t('今天') }}</span></div>
          </template>
          <template v-else>
          <div class="cal" :class="{ loading: calLoading }">
            <div class="cal-head">
              <button class="mini-btn" @click="calShift(-1)">‹</button>
              <b>{{ t('{y} 年 {m} 月', { y: String(cal.y), m: String(cal.m) }) }}</b>
              <button class="mini-btn" :disabled="calAtLatest" @click="calShift(1)">›</button>
            </div>
            <div class="cal-week"><span>{{ t('一') }}</span><span>{{ t('二') }}</span><span>{{ t('三') }}</span><span>{{ t('四') }}</span><span>{{ t('五') }}</span><span>{{ t('六') }}</span><span>{{ t('日') }}</span></div>
            <div class="cal-grid">
              <span v-for="n in calCells.blank" :key="'b' + n"></span>
              <div
                v-for="cellData in calCells.cells"
                :key="cellData.day"
                class="cal-cell"
                :class="'lv' + cellData.lv"
                :title="t('{date}：{tok} tokens · ¥{cost} · {n} 次', { date: `${cal.y}-${String(cal.m).padStart(2, '0')}-${String(cellData.day).padStart(2, '0')}`, tok: fmtTok(cellData.tokens), cost: fmtYuan(cellData.cost), n: String(cellData.requests) })"
              >
                <b>{{ cellData.day }}</b>
                <small v-if="cellData.tokens">{{ fmtTok(cellData.tokens) }}</small>
              </div>
            </div>
            <div class="cal-foot">
              <span>{{ t('颜色越深 = 当天 tokens 越多') }}</span>
              <span v-if="calUsage">{{ t('本月 {tok} tokens · ¥{cost}', { tok: fmtTok(calUsage.total.prompt + calUsage.total.completion), cost: fmtYuan(calUsage.total.cost) }) }}</span>
              <span v-else>{{ t('读取中…') }}</span>
            </div>
          </div>
          </template>

          <div v-if="billing.total.unpriced" class="hint">{{ t('有 {n} 次请求用的模型还没有单价，没算进费用。到下面的单价表里补上即可。', { n: String(billing.total.unpriced) }) }}</div>
          <div v-if="billing.total.avg_ttft_ms || billing.total.avg_tps" class="hint">
            {{ t('平均首字 {ttft} · 平均速度 {tps} tok/s', { ttft: fmtMs(billing.total.avg_ttft_ms), tps: String(billing.total.avg_tps || 0) }) }}<template v-if="billing.total.retries"> · {{ t('重试 {n} 次', { n: String(billing.total.retries) }) }}</template><template v-if="billing.total.failovers"> · {{ t('降级切换 {n} 次', { n: String(billing.total.failovers) }) }}</template>
          </div>
          <div v-if="billing.tasks && billing.tasks.turns" class="hint">
            {{ t('任务效率：{turns} 次任务 · 平均 {avg} 轮（中位 {med} / p90 {p90} / 最长 {max}）· ≥10 轮的 {ge10} 次吃掉 {pct}% 输入 token', { turns: String(billing.tasks.turns), avg: String(billing.tasks.avg_rounds), med: String(billing.tasks.median_rounds), p90: String(billing.tasks.p90_rounds), max: String(billing.tasks.max_rounds), ge10: String(billing.tasks.rounds_ge_10), pct: String(billing.tasks.long_turn_prompt_pct) }) }}
          </div>
        </div>
        <div v-else class="hint">{{ t('还没有用量记录。从现在起每次回答结束，都会按运营商返回的 token 数估算费用。') }}</div>
      </UiField>
      <UiField v-if="billing && billing.recent && billing.recent.length" :label="t('最近请求（耗时）')">
        <div v-for="r in billing.recent" :key="r.ts + r.model + (r.conv_id || '')" class="bill-row">
          <div class="bill-line">
            <span class="bill-name">{{ r.model }}<small v-if="r.kind && r.kind !== 'chat'" class="hint"> · {{ r.kind }}</small></span>
            <b class="bill-val" :class="{ warn: r.status && r.status !== 'ok' }">
              <template v-if="r.status && r.status !== 'ok'">{{ r.status }} · </template>{{ t('首字 {ttft}', { ttft: fmtMs(r.ttft_ms) }) }} · {{ r.tps ? r.tps + ' tok/s' : '—' }}
            </b>
          </div>
          <div class="hint">
            {{ t('{time} · {rounds} 轮 · 入 {inp} / 出 {out} · 缓存 {cached}', { time: fmtClock(r.ts), rounds: String(r.rounds || 1), inp: fmtTok(r.prompt), out: fmtTok(r.completion), cached: r.cached_pct != null ? r.cached_pct + '%' : '—' }) }}<template v-if="r.retries"> · {{ t('重试 {n}', { n: String(r.retries) }) }}{{ r.retry_reasons ? ' (' + r.retry_reasons + ')' : '' }}</template><template v-if="r.failovers"> · {{ t('切换 {n}', { n: String(r.failovers) }) }}</template>
          </div>
        </div>
      </UiField>
      <UiField v-if="billing && billing.by_model.length" :label="t('按模型')">
        <div v-for="m in billing.by_model" :key="m.model + '@' + m.provider" class="bill-row">
          <div class="bill-line">
            <span class="bill-name">{{ m.model }}</span>
            <b class="bill-val" :class="{ dim: !m.priced }">{{ m.priced ? '¥' + fmtYuan(m.cost) : t('未计价') }}</b>
          </div>
          <div class="hint">{{ m.provider || t('未知运营商') }} · {{ t('{n} 次 · 输入 {inp} / 输出 {out}', { n: String(m.requests), inp: fmtTok(m.prompt), out: fmtTok(m.completion) }) }}</div>
        </div>
      </UiField>

      <div class="section-title with-ops">
        <span>{{ t('模型单价') }} <small class="sec-note">{{ t('元 / 百万 tokens') }}</small></span>
        <button class="mini-btn" @click="showAllPrices = !showAllPrices">{{ showAllPrices ? t('只看常用的') : t('显示全部') }}</button>
      </div>
      <UiField>
        <div class="row" style="flex-wrap: wrap; gap: 6px">
          <button
            v-for="p in providerList"
            :key="p.id"
            class="mini-btn"
            :disabled="priceBusy === 'pull:' + p.id"
            @click="pullPrices(p.id, p.name || '')"
          >{{ priceBusy === 'pull:' + p.id ? t('拉取中…') : t('拉取 {name} 价目', { name: p.name || t('站点') }) }}</button>
        </div>
      </UiField>
      <UiField>
        <UiInput v-model="priceFilter" :placeholder="t('搜模型名，如 step-5')" autocapitalize="off" spellcheck="false" />
        <div class="price-list">
          <template v-for="p in priceShown" :key="p.model">
            <div v-if="priceDraft[p.model]" class="price-row">
              <div class="price-head">
                <span class="bill-name">{{ p.model }}</span>
                <span class="price-src">{{ p.source }}</span>
              </div>
              <div class="price-inputs">
                <span>{{ t('输入') }}<UiInput v-model="priceDraft[p.model].in" inputmode="decimal" placeholder="—" /></span>
                <span>{{ t('缓存命中') }}<UiInput v-model="priceDraft[p.model].cached_in" inputmode="decimal" :placeholder="t('同输入')" /></span>
                <span>{{ t('输出') }}<UiInput v-model="priceDraft[p.model].out" inputmode="decimal" placeholder="—" /></span>
                <button class="mini-btn" :disabled="priceBusy === p.model" @click="savePrice(p)">{{ t('保存') }}</button>
                <button v-if="p.in != null && p.source !== '阶跃官方价目（2026-11-26）'" class="mini-btn" @click="clearPriceRow(p)">{{ t('清除') }}</button>
              </div>
            </div>
          </template>
          <div v-if="!priceShown.length" class="hint">{{ t('没有匹配的模型。') }}</div>
        </div>
      </UiField>
      </div>

      <div v-show="tab === 'mcp'">
      <div class="section-title">{{ t('已接入的 MCP 服务器') }}</div>
      <UiField>
        <div v-if="!mcpServers.length" class="hint">{{ t('还没有接入。') }}</div>
        <div v-for="s in mcpServers" :key="s.name" class="mcp-card" :class="{ off: !s.enabled }">
          <div class="mcp-head">
            <i class="mcp-dot" :class="s.enabled ? (s.status === 'running' ? 'on' : s.status === 'error' ? 'bad' : 'wait') : 'off'"></i>
            <b>{{ s.name }}</b>
            <span class="mcp-tag">{{ s.transport === 'http' ? t('远程') : t('本机') }}</span>
            <span class="mcp-state">{{ mcpStatusText(s) }}<template v-if="s.tools.length"> · {{ t('{n} 个工具', { n: String(s.tools.length) }) }}</template></span>
            <UiSwitch :model-value="s.enabled" @update:model-value="toggleMcp(s)" />
          </div>
          <div class="mcp-desc">{{ s.transport === 'http' ? s.url : s.desc }}</div>
          <div v-if="s.error" class="hint mcp-err">{{ localizeServerMessage(s.error) }}</div>
          <div v-if="s.tools.length" class="mcp-tools">
            <button
              v-for="tl in s.tools"
              :key="tl.name"
              class="mcp-chip"
              :class="{ on: toolTest.server === s.name && toolTest.tool === tl.name, dim: s.status !== 'running' }"
              :disabled="s.status !== 'running'"
              @click="openToolTest(s, tl)"
            >{{ tl.name }}</button>
          </div>
          <div v-if="toolTest.server === s.name" class="mcp-test">
            <div class="hint"><b>{{ toolTest.tool }}</b> · {{ toolTest.desc || t('（这个工具没有说明）') }}</div>
            <UiTextarea v-model="toolTest.args" rows="3" :placeholder="toolArgsExample" autocapitalize="off" spellcheck="false" />
            <div class="row">
              <button class="mini-btn" :disabled="toolTest.running" @click="runToolTest">{{ toolTest.running ? t('执行中…') : t('运行') }}</button>
            </div>
            <pre v-if="toolTest.result" class="mcp-result" :class="{ err: toolTest.failed }">{{ toolTest.result }}</pre>
          </div>
          <div class="mcp-ops">
            <button class="mini-btn" @click="editMcp(s)">{{ mcpForm.editing === s.name ? t('编辑中') : t('编辑') }}</button>
            <button class="mini-btn" :disabled="!s.enabled || s.connecting" @click="reconnectMcp(s)">{{ t('重连') }}</button>
            <button class="mini-btn" @click="openLogs[s.name] = !openLogs[s.name]">{{ t('日志') }}</button>
            <button class="mini-btn danger" @click="delMcp(s)">{{ confirmDel === s.name ? t('确认删除') : t('删除') }}</button>
          </div>
          <pre v-if="openLogs[s.name]" class="mcp-log">{{ mcpLog(s) }}</pre>
        </div>
      </UiField>

      <div class="section-title">{{ t('添加服务器') }}</div>
      <UiField>
        <UiSegmented
          :model-value="mcpAddMode"
          :options="MCP_ADD_OPTS"
          @update:model-value="$event === 'manual' ? startManual() : (mcpAddMode = $event)"
        />
      </UiField>

      <UiField v-if="mcpAddMode === 'preset'">
        <div v-for="p in mcpPresets" :key="p.id" class="preset-row">
          <div class="preset-txt">
            <b>{{ p.title }}</b>
            <small>{{ p.desc }}</small>
            <small v-if="p.needs_key" class="preset-key">{{ t('需要你自己的 Key') }}</small>
          </div>
          <button class="mini-btn" :disabled="hasServer(p.name) || mcpSavingName === p.name" @click="addPreset(p)">
            {{ hasServer(p.name) ? t('已接入') : mcpSavingName === p.name ? t('连接中…') : p.needs_key ? t('去填写') : t('添加') }}
          </button>
        </div>
      </UiField>

      <UiField v-if="mcpAddMode === 'market'">
        <div v-if="mcpMkt.loading" class="hint">{{ t('读取市场…') }}</div>
        <div v-else-if="mcpMkt.err" class="hint">
          {{ mcpMkt.err }}
          <button class="mini-btn" @click="mcpMkt.items = []; ensureMcpMarket()">{{ t('重试') }}</button>
        </div>
        <div v-else-if="!mcpMkt.items.length" class="hint">{{ t('市场还没有上架服务器。') }}</div>
        <div v-for="e in mcpMkt.items" :key="e.title" class="preset-row">
          <div class="preset-txt">
            <b>{{ t(e.title) }}</b>
            <small>{{ t(e.desc || '') }}</small>
          </div>
          <button class="mini-btn" :disabled="mcpImporting" @click="installMcpMkt(e)">
            {{ mcpImporting ? t('连接中…') : t('安装') }}
          </button>
        </div>
      </UiField>

      <UiField v-if="mcpAddMode === 'json'" class="stack" :label="t('粘贴 MCP 配置')">
        <UiTextarea v-model="mcpJson" rows="7" :placeholder="jsonExample" autocapitalize="off" spellcheck="false" />
        <div class="row">
          <button class="mini-btn" :disabled="mcpImporting" @click="importMcp">{{ mcpImporting ? t('连接中…') : t('导入并连接') }}</button>
        </div>
        <div class="row" style="align-items: center; gap: 8px">
          <UiInput v-model="mcpUrl" :placeholder="t('或贴配置文件的链接（GitHub / Gitee 的 JSON 地址）')" autocapitalize="off" spellcheck="false" style="flex: 1; min-width: 0" />
          <button class="mini-btn" :disabled="mcpImporting" @click="importMcpUrl">{{ mcpImporting ? t('连接中…') : t('链接导入') }}</button>
        </div>
      </UiField>

      <UiField v-if="mcpAddMode === 'manual'" class="stack" :label="mcpForm.editing ? t('编辑 ') + mcpForm.editing : t('手动填写')">
        <UiSegmented v-model="mcpForm.kind" :options="MCP_KIND_OPTS" />
        <UiInput v-model="mcpForm.name" :placeholder="t('名称（字母/数字/-/_），如 files')" :disabled="!!mcpForm.editing" autocapitalize="off" spellcheck="false" />
        <template v-if="mcpForm.kind === 'stdio'">
          <UiInput v-model="mcpForm.command" :placeholder="t('启动命令，如 npx、node、uvx 或完整路径')" autocapitalize="off" spellcheck="false" />
          <UiTextarea v-model="mcpForm.args" class="short" rows="2" :placeholder="argsExample" autocapitalize="off" spellcheck="false" />
          <UiTextarea v-model="mcpForm.env" class="short" rows="2" :placeholder="t('环境变量（可选），每行一个：KEY=值')" autocapitalize="off" spellcheck="false" />
        </template>
        <template v-else>
          <UiInput v-model="mcpForm.url" :placeholder="MCP_URL_PH" autocapitalize="off" spellcheck="false" />
          <UiTextarea v-model="mcpForm.headers" class="short" rows="2" :placeholder="t('请求头（可选），每行一个：Authorization: Bearer 令牌')" autocapitalize="off" spellcheck="false" />
        </template>
        <div class="row">
          <button class="mini-btn" :disabled="!!mcpSavingName" @click="submitMcp">{{ mcpSavingName ? t('连接中…') : mcpForm.editing ? t('保存修改') : t('添加并连接') }}</button>
          <button v-if="mcpForm.editing" class="mini-btn" @click="resetMcpForm">{{ t('取消') }}</button>
        </div>
      </UiField>
      </div>

      <div v-show="tab === 'general'">
      <div class="section-title">{{ t('访问口令') }}</div>
      <UiField :label="t('本服务访问口令')">
        <div class="row">
          <UiInput :model-value="state.cfg.access_token || ''" readonly />
          <button class="mini-btn" @click="copyToken">{{ t('复制') }}</button>
        </div>
      </UiField>

      <div class="section-title">{{ t('配置迁移（换电脑用）') }}</div>
      <UiField>
        <div class="row">
          <button class="mini-btn" @click="exportConfig">{{ t('导出配置') }}</button>
          <button class="mini-btn" @click="importInput?.click()">{{ t('导入配置') }}</button>
          <input ref="importInput" type="file" accept=".json,application/json" style="display: none" @change="onImportFile" />
        </div>
      </UiField>

      </div>

      <div v-show="tab === 'memory'"><MemoryPanel /></div>

      <div v-show="tab === 'ext'"><ExtSheet /></div>

      <div v-show="tab === 'push'">
      <div class="section-title">{{ t('iPhone 通知推送') }}</div>
      <UiField>
        <div class="switch-row">
          <span>{{ pushEnabled ? t('通知已开启（本设备）') : pushSupported ? t('开启通知') : t('需先添加到主屏幕') }}{{ state.cfg.push_count ? t(' · 共 {n} 台设备', { n: String(state.cfg.push_count) }) : '' }}</span>
          <UiSwitch :model-value="pushEnabled" @update:model-value="togglePush" />
        </div>
        <div class="row" style="margin-top: 8px">
          <button class="mini-btn" :disabled="pushTesting || !pushEnabled" @click="testPush">{{ t('发送测试通知') }}</button>
        </div>
      </UiField>

      <div class="section-title">{{ t('自动化任务') }}</div>
      <UiField :label="t('新建任务')">
        <UiInput v-model="jobForm.title" :placeholder="t('内容：如 喝水 / 总结今日科技新闻')" />
        <div class="row">
          <UiInput v-model="jobForm.time" type="time" />
          <button class="mini-btn" :disabled="adding" @click="addJob">{{ t('添加') }}</button>
        </div>
        <UiSegmented v-model="jobForm.repeat" :options="REPEAT_OPTS" />
        <div v-if="jobForm.repeat === 'weekly'" class="week-chips">
          <button v-for="(d, i) in weekDays" :key="d" :class="{ on: jobForm.weekdays.includes(i + 1) }" @click="toggleWeekday(i + 1)">{{ d }}</button>
        </div>
        <div class="switch-row">
          <span>{{ t('AI 播报（到点让 AI 围绕内容生成一段播报再推）') }}</span>
          <UiSwitch v-model="jobForm.ai" />
        </div>
      </UiField>
      <UiField v-if="jobs.length" :label="t('已有任务（{n}）', { n: String(jobs.length) })">
        <div v-for="j in jobs" :key="j.id" class="job-row">
          <span class="job-txt">
            {{ j.title }} · {{ j.time }} · {{ repeatLabel(j) }}
            <small v-if="j.enabled !== false && j.next_run" class="job-next">{{ t('下次 {time}', { time: j.next_run }) }}</small>
            <small v-else class="job-next">{{ t('已暂停') }}</small>
          </span>
          <span class="job-ops">
            <button class="mini-btn" @click="toggleJob(j)">{{ j.enabled === false ? t('继续') : t('暂停') }}</button>
            <button class="mini-btn" @click="delJob(j.id)">{{ t('删除') }}</button>
          </span>
        </div>
      </UiField>
      <UiField v-else />
      </div>

      <div v-show="tab === 'version'">
      <div class="section-title">{{ t('版本更新') }}</div>
      <UiField class="ver-card">
        <div class="ver-row"><span>{{ t('当前版本') }}</span><b>{{ appVer ? 'v' + appVer : '—' }}</b></div>
        <div class="ver-row"><span>{{ t('最新版本') }}</span><b>{{ verLatest ? 'v' + verLatest : '—' }}</b></div>
        <div class="ver-status">{{ verStatusLine }}</div>
        <div class="ver-bar" v-if="upd.status === 'downloading'"><i :style="{ width: upd.percent + '%' }"></i></div>
        <div class="row">
          <button class="ver-btn" :disabled="verBusy" @click="checkNow">{{ verBusy ? t('检查中…') : t('检查更新') }}</button>
          <button v-if="upd.status === 'available'" class="ver-btn" @click="downloadNow">{{ t('完整更新 v{version}', { version: String(upd.version) }) }}</button>
          <button v-if="upd.status === 'ready'" class="ver-btn primary" @click="installNow">{{ t('重启并安装 v{version}', { version: String(upd.version) }) }}</button>
          <button class="ver-btn" @click="openReleases">{{ t('打开下载页') }}</button>
        </div>
      </UiField>
      </div>
    </div>
  </div>
  </UiSheet>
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
.ver-bar i { display: block; height: 100%; background: var(--accent); transition: width var(--dur-3) var(--ease-out); }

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
  transition: border-color 0.18s var(--ease-out, ease-out), opacity 0.2s var(--ease-out, ease-out);
  animation: mcp-card-in 0.24s var(--ease-out, ease-out) both;
}
.mcp-card:hover {
  border-color: color-mix(in srgb, var(--accent) 30%, var(--line));
}
.mcp-card.off {
  opacity: 0.62;
}
@keyframes mcp-card-in {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: none; }
}
@media (prefers-reduced-motion: reduce) {
  .mcp-card { animation: none; transition: none; }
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
  cursor: pointer;
  transition: border-color 0.16s var(--ease-out, ease-out), color 0.16s var(--ease-out, ease-out), transform 0.12s var(--ease-press, ease-out);
}
.mcp-chip:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--txt);
  transform: translateY(-1px);
}
.mcp-chip:active:not(:disabled) {
  transform: scale(0.97);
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
.snd-vol-num {
  flex: none;
  width: 40px;
  text-align: right;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
</style>


