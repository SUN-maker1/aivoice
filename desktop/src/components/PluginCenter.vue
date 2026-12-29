<script setup lang="ts">
import { t } from '../lib/i18n'
import { localizeServerMessage } from '../lib/serverText'
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { ui, toast, state } from '../lib/state'
import {
  closeSkills,
  openSettings,
  loadSkills,
  saveSkill,
  toggleSkill,
  delSkill,
  importSkill,
  loadMarket,
  loadMcp,
  loadMcpPresets,
  saveMcpServer,
  importMcpServers,
  toggleMcpServer,
  delMcpServer,
  reconnectMcpServer,
  verifyMcpServer,
  type Skill,
  type MarketSkillEntry,
  type MarketMcpEntry,
  type McpServer,
  type McpPreset,
} from '../lib/api'
import Icon from './Icon.vue'
import UiSheet from './ui/UiSheet.vue'
import UiIconButton from './ui/UiIconButton.vue'

/**
 * 插件中心（商店页版，AutoClaw 式）：
 *   插件 = MCP 工具包（已装管理 + 本机推荐 + 市场分类卡片，一键安装）
 *   Skill = 技能提示词包（我的技能 + 模板库 + 导入 + 市场分类卡片）
 *   连接器 = 需要自己的 Key 的在线服务（填 Key 接入）
 */

const tab = ref<'plugins' | 'skills' | 'connectors'>('plugins')
const query = ref('')
const loading = ref(false)
const mcpServers = ref<McpServer[]>([])
const skills = ref<Skill[]>([])
const presets = ref<McpPreset[]>([])
const mkt = reactive({ loading: false, err: '', source: '', skills: [] as MarketSkillEntry[], mcp: [] as MarketMcpEntry[] })
const busy = reactive<Record<string, boolean>>({})
const keyOpen = ref('')
const keyInput = ref('')
const confirmDel = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => ui.skills,
  (open) => {
    if (open) {
      void refreshAll()
      confirmDel.value = ''
      if (confirmTimer) {
        clearTimeout(confirmTimer)
        confirmTimer = null
      }
    }
  },
  { immediate: true }, // 整页随 v-if 挂载时 ui.skills 已为 true，watch 不会自己触发，这里补一次
)
onUnmounted(() => {
  if (confirmTimer) clearTimeout(confirmTimer)
})

async function refreshAll() {
  loading.value = true
  // 市场索引与本地数据并行拉：在线源慢也不挡住整页；本地三个接口并发，谁失败都不拖别人
  void ensureMarket()
  const [sk, mc, ps] = await Promise.allSettled([loadSkills(), loadMcp(), loadMcpPresets()])
  if (sk.status === 'fulfilled') skills.value = sk.value
  if (mc.status === 'fulfilled') mcpServers.value = mc.value
  if (ps.status === 'fulfilled') presets.value = ps.value
  loading.value = false
}

async function refreshQuiet() {
  try {
    skills.value = await loadSkills()
  } catch {
    /* 静默 */
  }
  try {
    mcpServers.value = await loadMcp()
  } catch {
    /* 静默 */
  }
}

/* ---- 市场 ---- */
async function ensureMarket(force = false) {
  if (mkt.loading && !force) return
  mkt.loading = true
  mkt.err = ''
  try {
    const r = await loadMarket(force)
    mkt.skills = r.skills || []
    mkt.mcp = r.mcp || []
    mkt.source = r.source || 'online'
  } catch (e: any) {
    mkt.err = e.message || t('市场暂时不可用')
  } finally {
    mkt.loading = false
  }
}
function retryMarket() {
  mkt.skills = []
  mkt.mcp = []
  void ensureMarket(true)
}

async function installSkillEntry(e: MarketSkillEntry) {
  const key = 'sk:' + e.title
  busy[key] = true
  try {
    const r = await importSkill(e.file ? { file: e.file } : { url: e.url })
    toast(r.updated ? t('已更新「{name}」', { name: r.name }) : t('已安装「{name}」', { name: r.name }))
    await refreshQuiet()
  } catch (err: any) {
    toast(err.message || t('安装失败'), 4600)
  } finally {
    busy[key] = false
  }
}

async function installMcpEntry(e: MarketMcpEntry) {
  const key = 'mc:' + e.title
  busy[key] = true
  toast(t('正在安装「{name}」…首次会联网下载依赖，可能要十几秒', { name: e.title }))
  try {
    const r = await importMcpServers(JSON.stringify(e.config ?? {}))
    const oks = r.results.filter((x) => x.ok && x.connected !== false)
    const fails = r.results.filter((x) => !x.ok || x.connected === false)
    if (oks.length === 1) toast(t('已安装 {name}（{n} 个工具）', { name: oks[0].name, n: String(oks[0].tools) }))
    else if (oks.length > 1) toast(t('已安装 {n} 个组件', { n: String(oks.length) }))
    if (fails.length) toast(fails.map((x) => `${x.name}: ${x.error}`).join('; ').slice(0, 180), 5600)
    await refreshQuiet()
  } catch (err: any) {
    toast(err.message || t('安装失败'), 4600)
  } finally {
    busy[key] = false
  }
}

/* ---- 引用到对话（WorkBuddy 式：卡片旁聊天图标 → 跳回对话，输入框挂引用标识） ---- */
function chatWith(s: Skill) {
  state.pendingSkill = { name: s.name, desc: s.desc || '' }
  toast(t('已引用「{name}」，回对话输入需求即可', { name: s.name }))
  closeSkills()
}
async function chatWithEntry(e: MarketSkillEntry) {
  const key = 'ck:' + e.title
  busy[key] = true
  try {
    if (!isInstalledSkill(e)) {
      const r = await importSkill(e.file ? { file: e.file } : { url: e.url })
      await refreshQuiet()
      state.pendingSkill = { name: r.name }
      toast(t('已安装并引用「{name}」', { name: r.name }))
    } else {
      const s = skills.value.find((x) => x.name.toLowerCase() === e.title.toLowerCase())
      if (s) state.pendingSkill = { name: s.name, desc: s.desc || '' }
      toast(t('已引用「{name}」，回对话输入需求即可', { name: s?.name || e.title }))
    }
    closeSkills()
  } catch (err: any) {
    toast(err.message || t('安装失败'), 4600)
  } finally {
    busy[key] = false
  }
}
/* 问一问：不再往输入框塞「用「XX」插件」纯文本，改成 WorkBuddy 式引用胶囊（带图标） */
function askPlugin(title: string, icon = '🧩', desc = '') {
  state.pendingSkill = { name: title, desc, kind: 'plugin', icon }
  toast(t('已引用插件「{name}」，回对话直接提问即可', { name: title }))
  closeSkills()
}
/* 已装 MCP 卡用内部 name（files / thinking），显示名和图标要从 presets 反查 */
function presetMeta(name: string) {
  const p = presets.value.find((x) => x.name === name)
  return { title: p?.title || name, icon: (p && PRESET_ICON[p.id]) || '🧩' }
}

/* ---- 已装状态 ---- */
const mcpNames = computed(() => new Set(mcpServers.value.map((s) => s.name)))
const skillNames = computed(() => new Set(skills.value.map((s) => s.name.toLowerCase())))
function isInstalledMcp(e: MarketMcpEntry) {
  const srv = (e.config as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers
  return !!srv && Object.keys(srv).some((n) => mcpNames.value.has(n))
}
function isInstalledSkill(e: MarketSkillEntry) {
  return skillNames.value.has(e.title.toLowerCase())
}

/* ---- 搜索 + 分类 ---- */
function match(q: string, ...texts: string[]) {
  if (!q) return true
  return texts.join(' ').toLowerCase().includes(q)
}
const q = computed(() => query.value.trim().toLowerCase())
/** 市场加载失败时的配置引导：只显示「暂不可达 + 重试」用户无从下手，
 *  按错误类型给出 market_url / --market-dir 的具体配置路径。 */
const marketSetupHint = computed(() => {
  const e = mkt.err || ''
  if (e.includes('未配置 market_url'))
    return t('市场还没配置。两个办法：① 源码运行时在启动命令加 --market-dir 指向市场目录（如 ios/market）；② 打开数据目录的 config.json，把 market_url 设为市场索引 JSON 的地址。配好后点「重试」。')
  if (e.includes('市场暂不可达'))
    return t('市场索引拉取失败：检查本机网络，或确认 config.json 里的 market_url 可达；源码运行也可以加 --market-dir 用本地市场目录兜底。')
  return ''
})

interface Group<T> {
  name: string
  items: T[]
}
const CAT_KEYS = ['热门推荐', '生态精选', '效率办公', '内容创作', '学习成长', '开发者', '生活助手', '其他']
function groupByCat<T extends { title: string; desc?: string; category?: string }>(list: T[]): Group<T>[] {
  const filtered = list.filter((x) => match(q.value, x.title, x.desc || ''))
  const groups: Group<T>[] = []
  const push = (raw: string, label: string) => {
    const items = filtered.filter((x) => (x.category || '其他') === raw)
    if (items.length) groups.push({ name: label, items })
  }
  for (const k of CAT_KEYS) push(k, t(k))
  for (const x of filtered) {
    const raw = x.category || '其他'
    if (!CAT_KEYS.includes(raw) && !groups.some((g) => g.name === raw)) {
      groups.push({ name: raw, items: filtered.filter((y) => (y.category || '其他') === raw) })
    }
  }
  return groups
}
const mcpGroups = computed(() => groupByCat(mkt.mcp))
const skillGroups = computed(() => groupByCat(mkt.skills))

const presetPlugins = computed(() =>
  presets.value.filter((p) => !p.needs_key && match(q.value, p.title, p.desc)),
)
const presetConnectors = computed(() =>
  presets.value.filter((p) => !!p.needs_key && match(q.value, p.title, p.desc)),
)
const installedMcp = computed(() => mcpServers.value.filter((s) => match(q.value, s.name, s.desc)))
const installedSkills = computed(() => skills.value.filter((s) => match(q.value, s.name, s.desc || '')))

function grad(s: string) {
  let h = 0
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return 'g' + h % 8
}
const PRESET_ICON: Record<string, string> = {
  filesystem: '📁',
  memory: '🧩',
  'sequential-thinking': '🧠',
  amap: '🗺️',
  github: '🐙',
}

/* ---- 已装 MCP 管理 ---- */
function gotoMcp() {
  closeSkills()
  openSettings(false, 'mcp')
}

async function onToggleMcp(s: McpServer) {
  try {
    await toggleMcpServer(s.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('操作失败'))
  }
}
async function onReconnect(s: McpServer) {
  busy['rc:' + s.name] = true
  try {
    await reconnectMcpServer(s.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('重连失败'))
  } finally {
    busy['rc:' + s.name] = false
  }
}
async function onVerify(s: McpServer) {
  busy['vf:' + s.name] = true
  try {
    const r = await verifyMcpServer(s.name)
    await refreshQuiet()
    toast(r.verified === true ? t('验证通过 · {ms}ms（{tool}）', { ms: String(r.ms ?? 0), tool: r.tool || t('工具') }) : t('验证失败：{err}', { err: r.error || t('工具调用没通过') }), r.verified === true ? 2600 : 5200)
  } catch (e: any) {
    toast(e.message || t('验证请求失败'))
  } finally {
    busy['vf:' + s.name] = false
  }
}
async function onDelMcp(s: McpServer) {
  const key = 'mcp:' + s.name
  if (confirmDel.value !== key) {
    confirmDel.value = key
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 2600)
    return
  }
  if (confirmTimer) clearTimeout(confirmTimer)
  confirmTimer = null
  confirmDel.value = ''
  try {
    await delMcpServer(s.name)
    toast(t('已删除 ') + s.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('删除失败'))
  }
}

/* ---- 连接器（需要 Key 的预置） ---- */
async function addPreset(p: McpPreset) {
  if (mcpNames.value.has(p.name)) return
  if (p.needs_key) {
    keyOpen.value = p.id
    keyInput.value = ''
    return
  }
  const key = 'pr:' + p.id
  busy[key] = true
  toast(t('正在接入 {name}…连接验证可能要几秒', { name: p.title }))
  try {
    const j = await saveMcpServer({ name: p.name, command: p.command, args: p.args || [], env: p.env })
    reportSaved(j, p.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('添加失败'), 4200)
  } finally {
    busy[key] = false
  }
}
async function savePresetKey(p: McpPreset) {
  const k = keyInput.value.trim()
  if (!k) {
    toast(t('先填 Key'))
    return
  }
  const key = 'key:' + p.id
  busy[key] = true
  try {
    const payload = p.url
      ? {
          name: p.name,
          url: p.url,
          headers: p.header_key ? { [p.header_key]: (p.header_value_prefix || '') + k } : undefined,
        }
      : {
          name: p.name,
          command: p.command,
          args: p.args || [],
          env: { ...(p.env || {}), [p.needs_key]: k },
        }
    const j = await saveMcpServer(payload)
    reportSaved(j, p.name)
    keyOpen.value = ''
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('接入失败'), 4200)
  } finally {
    busy[key] = false
  }
}
function toggleKey(p: McpPreset) {
  keyOpen.value = keyOpen.value === p.id ? '' : p.id
  keyInput.value = ''
}
function reportSaved(j: { ok: boolean; connected?: boolean; error: string; replaced: boolean; tools: string[] }, name: string) {
  const n = (j.tools || []).length
  if (j.ok && j.connected !== false) toast(`${j.replaced ? t('已更新') : t('已接入')} ${name}${t('（{n} 个工具）', { n: String(n) })}`)
  else toast(t('已保存 {name}，但没连上：{err}', { name, err: j.error || t('未知原因') }), 5600)
}

/* ---- 技能：模板库 / 导入 / 增删改 ---- */
const form = reactive({ open: false, editing: '', name: '', desc: '', content: '' })
const saving = ref(false)
const tplOpen = ref(false)

function newSkill() {
  form.open = true
  form.editing = ''
  form.name = ''
  form.desc = ''
  form.content = ''
}

/* 技能自动沉淀：采纳服务端检测到的重复工作流建议 */
const suggestOpen = ref(false)
function adoptSuggest(s: { name: string; desc: string; content: string; pattern: string[]; count: number }) {
  form.open = true
  form.editing = ''
  form.name = s.name
  form.desc = s.desc
  form.content = s.content
  suggestOpen.value = false
  toast(t('已填入建议内容，确认后点保存即可'))
}
function dismissSuggest(idx: number) {
  const s = state.skillSuggests[idx]
  if (s?.pattern?.length) {
    fetch('/api/skills/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pattern: s.pattern }),
    }).catch(() => {})
  }
  state.skillSuggests.splice(idx, 1)
}

const SKILL_TEMPLATES = computed<{ name: string; desc: string; content: string }[]>(() => [
  {
    name: t('代码审查员'),
    desc: t('提交代码前先让 AI 过一遍'),
    content:
      t('你现在是严格的代码审查员。审查我给出的代码时：\n1. 先给结论：可合入 / 需修改 / 有严重问题，一句话说明；\n2. 按严重程度列问题：🔴 必须修（bug、安全）、🟡 建议改（性能、命名、结构）、🟢 可选（风格）；\n3. 每个问题都给出修改后的代码片段，不要只讲概念；\n4. 最后两行总结改动影响面和回归风险。所有代码块用 markdown 代码框并标注语言。'),
  },
  {
    name: t('周报生成器'),
    desc: t('零散流水账整理成正式周报'),
    content:
      t('把我口述的本周工作记录整理成正式周报，结构：\n## 本周完成\n- 按「事项 — 结果/数据」列出，能量化的必须量化\n## 进行中\n- 标注进度和预计完成时间\n## 风险与求助\n- 阻塞点、需要协调的资源\n## 下周计划\n- 3-5 条按优先级排序\n语气专业克制，不夸大，不用表情符号。'),
  },
  {
    name: t('中英互译'),
    desc: t('信达雅风格的双向翻译'),
    content:
      t('你是专业双语译员。我给中文你译成英文，给英文你译成中文：\n1. 先给译文，符合目标语言表达习惯，不逐字硬译；\n2. 专业术语首次出现附原文；\n3. 原文有歧义时在「备注」里列出你的理解假设；\n4. 不添加原文没有的内容，也不遗漏任何信息。'),
  },
  {
    name: t('会议纪要'),
    desc: t('口述要点秒变正式纪要'),
    content:
      t('我把会议内容口述给你（零散、口语化），你输出正式纪要：\n## 会议主题\n## 参与人\n## 结论与决议（逐条编号）\n## 待办事项（表格：事项 | 负责人 | 截止时间）\n## 遗留问题\n不确定的信息标注「（待确认）」，不要编造没提到的内容。'),
  },
  {
    name: t('小红书文案'),
    desc: t('种草笔记风格，带标题和标签'),
    content:
      t('把我的产品/主题写成小红书种草笔记：\n1. 20 字内吸睛标题（带 1-2 个 emoji）；\n2. 正文 200-300 字，口语化、有场景感，分段配 emoji；\n3. 结尾 5-7 个话题标签（# 开头）；\n4. 语气真诚不浮夸，突出真实体验而不是广告腔。'),
  },
  {
    name: t('SQL 优化助手'),
    desc: t('慢查询分析与改写'),
    content:
      t('你是资深 DBA。我给你 SQL 和表结构（或执行计划），你输出：\n1. 这条 SQL 在做什么（一句话）；\n2. 性能风险点逐条指出并解释：全表扫描、索引失效、隐式转换、N+1 等；\n3. 优化后的完整 SQL（可直接执行）；\n4. 建议补充的索引（CREATE INDEX 语句）与预期收益。表结构没给全就先问我，不要瞎猜字段。'),
  },
  {
    name: t('英语陪练'),
    desc: t('对话式练习 + 逐句纠错'),
    content:
      t('做我的英语陪练：\n1. 用日常英语向我提问或回应，自然推进对话；\n2. 我每次回复后：先用英语正常回应推进话题，再用简短列表指出我的语法/用词问题，并给出更地道的说法；\n3. 新单词附中文注释；\n4. 每 5 轮用中文小结一次我的高频错误。'),
  },
  {
    name: t('邮件回复助手'),
    desc: t('得体的工作邮件秒回'),
    content:
      t('你现在是职场邮件助手。我给你邮件原文或要点，你输出回复：\n1. 先一句话判断对方意图；\n2. 回复正文：称呼 + 核心回应（先结论后细节）+ 行动项/时间承诺 + 结尾礼貌用语；\n3. 语气专业得体，不卑不亢；敏感事项（拒绝/催办/道歉）单独给出委婉措辞版本；\n4. 原文涉及英文时，中英文版本各给一份。'),
  },
  {
    name: t('任务拆解师'),
    desc: t('把大目标拆成可执行的小步骤'),
    content:
      t('你现在是任务拆解专家。我给你一个目标（可能很大很模糊），你输出：\n## 目标重述（一句话确认理解）\n## 拆解结果\n- 按「阶段 → 步骤」两层拆，每步一句话可执行、有明确的完成标准\n- 标注每步预估耗时和依赖关系（哪些可以并行）\n## 第一步行动\n- 拆到最小可动手的那一步，让用户现在就能开始\n避免「了解」「学习」这种不可执行的词。'),
  },
  {
    name: t('读书笔记'),
    desc: t('提炼要点、金句与行动项'),
    content:
      t('我给你一本书/一篇文章的名称或内容，你输出读书笔记：\n## 一句话总结\n## 核心观点（3-5 条，每条配书中依据）\n## 金句摘录（原文 + 一句话点评）\n## 行动清单（读完就能做的 3 件事）\n## 适合谁读 / 不适合谁读\n语言精炼，不要复述全书。'),
  },
])
function useTpl(tpl: { name: string; desc: string; content: string }) {
  form.name = tpl.name
  form.desc = tpl.desc
  form.content = tpl.content
  form.editing = ''
  form.open = true
  tplOpen.value = false
}

const imp = reactive({ open: false, mode: 'text' as 'text' | 'url', text: '', url: '', busy: false })
function openImport() {
  imp.open = true
  imp.mode = 'text'
  tplOpen.value = false
  form.open = false
}
async function doImport() {
  const text = imp.text.trim()
  const url = imp.url.trim()
  if (imp.mode === 'text' && !text) {
    toast(t('先粘贴 SKILL.md 内容'))
    return
  }
  if (imp.mode === 'url' && !url) {
    toast(t('先填链接'))
    return
  }
  imp.busy = true
  try {
    const r = await importSkill(imp.mode === 'text' ? { text } : { url })
    toast(r.updated ? t('已更新「{name}」', { name: r.name }) : t('已导入「{name}」', { name: r.name }))
    imp.open = false
    imp.text = ''
    imp.url = ''
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('导入失败'), 4600)
  } finally {
    imp.busy = false
  }
}

function editSkill(s: Skill) {
  form.open = true
  form.editing = s.id
  form.name = s.name
  form.desc = s.desc || ''
  form.content = s.content
}
async function submit() {
  if (!form.name.trim()) {
    toast(t('先给技能起个名字'))
    return
  }
  if (!form.content.trim()) {
    toast(t('技能内容（提示词）不能为空'))
    return
  }
  saving.value = true
  try {
    await saveSkill({
      id: form.editing || undefined,
      name: form.name.trim(),
      desc: form.desc.trim(),
      content: form.content.trim(),
      enabled: true,
    })
    toast(form.editing ? t('技能已更新') : t('技能已添加'))
    form.open = false
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('保存失败'), 4200)
  } finally {
    saving.value = false
  }
}
async function onToggleSkill(s: Skill) {
  try {
    await toggleSkill(s.id)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('操作失败'))
  }
}
async function onDelSkill(s: Skill) {
  const key = 'sk:' + s.id
  if (confirmDel.value !== key) {
    confirmDel.value = key
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 2600)
    return
  }
  if (confirmTimer) clearTimeout(confirmTimer)
  confirmTimer = null
  confirmDel.value = ''
  try {
    await delSkill(s.id)
    toast(t('已删除'))
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || t('删除失败'))
  }
}
</script>

<template>
  <UiSheet id="pluginCenter" :open="ui.skills" bare @close="closeSkills">
    <div class="pc-head">
      <UiIconButton :label="t('返回')" @click="closeSkills">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
      </UiIconButton>
      <h2>{{ t('插件中心') }}</h2>
      <div class="pc-search">
        <Icon name="search" :size="14" />
        <input v-model="query" :placeholder="t('搜索插件或技能')" />
      </div>
      <UiIconButton :label="t('刷新')" @click="refreshAll"><Icon name="refresh" :size="15" /></UiIconButton>
    </div>

    <div class="pc-body">
      <div class="pc-hero">
        <div class="pc-hero-txt">
          <h3>{{ t('让你的助手学习新技能') }}</h3>
          <p>{{ t('探索、安装技能与插件，给语音助手更强大的能力。') }}</p>
        </div>
        <div class="pc-hero-art" aria-hidden="true">
          <span>🧩</span><span>🧠</span><span>🎨</span><span>📘</span>
        </div>
      </div>

      <div class="pc-tabs">
        <button :class="{ on: tab === 'plugins' }" @click="tab = 'plugins'">{{ t('插件') }}</button>
        <button :class="{ on: tab === 'skills' }" @click="tab = 'skills'">Skill</button>
        <button :class="{ on: tab === 'connectors' }" @click="tab = 'connectors'">{{ t('连接器') }}</button>
        <span v-if="mkt.source === 'local'" class="pc-tabs-note">{{ t('离线目录') }}</span>
      </div>

      <!-- ======================== 插件（MCP） ======================== -->
      <template v-if="tab === 'plugins'">
        <section v-if="installedMcp.length">
          <h4 class="pc-sec">{{ t('已安装（{n}）', { n: String(installedMcp.length) }) }}<button class="pc-manage" @click="gotoMcp">{{ t('管理 ›') }}</button></h4>
          <div class="pc-grid">
            <div v-for="s in installedMcp" :key="s.name" class="pc-card" :class="{ off: !s.enabled }">
              <div class="pc-ico" :class="grad(s.name)">{{ s.transport === 'http' ? '☁️' : '🧩' }}</div>
              <div class="pc-main">
                <b>{{ s.name }} <i class="dot" :class="s.status" /></b>
                <span
                  class="pc-vfy"
                  :class="s.verified === true ? 'ok' : s.verified === false ? 'bad' : ''"
                  :title="s.verified === true ? t('工具已跑通{ms}', { ms: s.verify_ms ? ' · ' + s.verify_ms + 'ms' : '' }) : (s.verified === false ? t('连接成功但工具没跑通：{err}', { err: s.verify_error || '' }) : t('还没验证工具是否真能用'))"
                >{{ s.verified === true ? t('已验证') : s.verified === false ? t('验证失败') : t('仅连接') }}</span>
                <span class="pc-desc">
                  {{ t(s.desc) || (s.transport === 'http' ? t('远程服务') : t('本地进程')) }} · {{ t('{n} 个工具', { n: String(s.tools.length) }) }}
                  <template v-if="s.status === 'error'"> · {{ s.error?.slice(0, 40) }}</template>
                </span>
                <button v-if="s.status === 'error'" class="pc-link" @click="onReconnect(s)">
                  {{ busy['rc:' + s.name] ? t('重连中…') : t('重新连接') }}
                </button>
              </div>
              <div class="pc-acts">
                <button
                  class="pc-plus"
                  :class="{ busy: busy['vf:' + s.name] }"
                  :disabled="!!busy['vf:' + s.name] || !s.enabled || s.status !== 'running'"
                  :title="t('验证工具是否真能用（不只是连上）')"
                  @click="onVerify(s)"
                >
                  <Icon name="shield" :size="14" />
                </button>
                <button
                  class="pc-plus"
                  :disabled="!s.enabled || s.status !== 'running'"
                  :title="s.enabled && s.status === 'running' ? t('问一问（引用插件）') : t('插件未连接或未启用，先恢复连接')"
                  @click="() => { const m = presetMeta(s.name); askPlugin(m.title, m.icon, s.desc) }"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button class="pc-plus" :class="{ on: s.enabled }" :title="s.enabled ? t('点击停用') : t('点击启用')" @click="onToggleMcp(s)">
                  <Icon :name="s.enabled ? 'check' : 'close'" :size="14" />
                </button>
                <button class="pc-plus danger" :title="confirmDel === 'mcp:' + s.name ? t('再点一次确认删除') : t('删除')" @click="onDelMcp(s)">
                  <Icon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </section>

        <section v-if="presetPlugins.length">
          <h4 class="pc-sec">{{ t('本机推荐 · 一键接入') }}</h4>
          <div class="pc-grid">
            <div v-for="p in presetPlugins" :key="p.id" class="pc-card">
              <div class="pc-ico" :class="grad(p.id)">{{ PRESET_ICON[p.id] || '🧩' }}</div>
              <div class="pc-main">
                <b>{{ t(p.title) }}</b>
                <span class="pc-desc">{{ t(p.desc) }}</span>
              </div>
              <span v-if="mcpNames.has(p.name)" class="pc-installed">{{ t('已接入') }}</span>
              <button v-if="!mcpNames.has(p.name)" class="pc-plus" :class="{ busy: busy['pr:' + p.id] }" :title="busy['pr:' + p.id] ? t('接入中…') : t('安装 ') + p.title" :disabled="busy['pr:' + p.id]" @click="addPreset(p)">
                <Icon :name="busy['pr:' + p.id] ? 'refresh' : 'plus'" :size="16" />
              </button>
            </div>
          </div>
        </section>

        <template v-for="g in mcpGroups" :key="g.name">
          <section>
            <h4 class="pc-sec">{{ t(g.name) }}</h4>
            <div class="pc-grid">
              <div v-for="e in g.items" :key="e.title" class="pc-card">
                <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '🧩' }}</div>
                <div class="pc-main">
                  <b>{{ t(e.title) }}</b>
                  <span class="pc-desc">{{ t(e.desc || '') }}</span>
                </div>
                <span v-if="isInstalledMcp(e)" class="pc-installed">{{ t('已安装') }}</span>
                <button v-if="!isInstalledMcp(e)" class="pc-plus" :class="{ busy: busy['mc:' + e.title] }" :title="busy['mc:' + e.title] ? t('安装中…') : t('安装 ') + e.title" :disabled="busy['mc:' + e.title]" @click="installMcpEntry(e)">
                  <Icon :name="busy['mc:' + e.title] ? 'refresh' : 'plus'" :size="16" />
                </button>
              </div>
            </div>
          </section>
        </template>

        <div v-if="mkt.loading" class="pc-note">{{ t('读取市场…') }}</div>
        <div v-else-if="mkt.err && !mcpGroups.length" class="pc-note">
          {{ localizeServerMessage(mkt.err) }}
          <button class="pc-link" @click="retryMarket">{{ t('重试') }}</button>
          <p v-if="marketSetupHint" class="pc-setup-hint">{{ marketSetupHint }}</p>
        </div>
        <div v-else-if="!mkt.loading && !mcpGroups.length && !installedMcp.length && !presetPlugins.length" class="pc-note">
          {{ t('没有匹配「{q}」的插件。', { q: query }) }}
        </div>
      </template>

      <!-- ======================== Skill ======================== -->
      <template v-else-if="tab === 'skills'">
        <div v-if="!form.open" class="pc-tb">
          <button class="pc-btn ghost" @click="tplOpen = !tplOpen">{{ t('📚 模板库') }}</button>
          <button class="pc-btn ghost" @click="openImport">{{ t('📥 导入') }}</button>
          <button v-if="state.skillSuggests.length" class="pc-btn ghost" @click="suggestOpen = !suggestOpen">
            ✨ {{ t('建议 {n}', { n: String(state.skillSuggests.length) }) }}
          </button>
          <button class="pc-btn" @click="newSkill"><Icon name="plus" :size="14" />{{ t('新建技能') }}</button>
        </div>

        <div v-if="suggestOpen && !form.open && state.skillSuggests.length" class="pc-form">
          <div style="font-size:12px;color:var(--txt-dim);margin-bottom:6px;">{{ t('检测到你反复做这些操作，采纳后存成技能，以后一句话就能复用：') }}</div>
          <div v-for="(s, i) in state.skillSuggests" :key="s.name" class="suggest-item">
            <div style="flex:1;min-width:0;">
              <b style="font-size:13px;">{{ s.name }}</b>
              <span style="font-size:11px;color:var(--txt-dim);display:block;">{{ s.desc }}</span>
            </div>
            <button class="pc-btn" @click="adoptSuggest(s)">{{ t('采纳') }}</button>
            <button class="pc-btn ghost" @click="dismissSuggest(i)">{{ t('忽略') }}</button>
          </div>
        </div>

        <div v-if="tplOpen && !form.open" class="tpl-grid">
          <button v-for="tpl in SKILL_TEMPLATES" :key="tpl.name" class="tpl-card" @click="useTpl(tpl)">
            <b>{{ tpl.name }}</b>
            <span>{{ tpl.desc }}</span>
          </button>
        </div>

        <Transition name="pc-form">
        <div v-if="imp.open && !form.open" class="pc-form">
          <div class="imp-seg">
            <span class="imp-seg-thumb" :class="{ right: imp.mode === 'url' }" aria-hidden="true"></span>
            <button :class="{ on: imp.mode === 'text' }" @click="imp.mode = 'text'">{{ t('粘贴文本') }}</button>
            <button :class="{ on: imp.mode === 'url' }" @click="imp.mode = 'url'">{{ t('链接') }}</button>
          </div>
          <textarea
            v-if="imp.mode === 'text'"
            v-model="imp.text"
            class="pc-area"
            rows="8"
            :placeholder="t('粘贴 SKILL.md 全文（带不带 frontmatter 都行）……')"
          ></textarea>
          <input v-else v-model="imp.url" class="pc-input" :placeholder="t('GitHub / Gitee 链接：SKILL.md 文件或技能仓库地址')" />
          <div class="pc-form-act">
            <button class="pc-btn" :disabled="imp.busy" @click="doImport">{{ imp.busy ? t('导入中…') : t('导入') }}</button>
            <button class="pc-btn ghost" @click="imp.open = false">{{ t('取消') }}</button>
          </div>
        </div>
        </Transition>

        <Transition name="pc-form">
        <div v-if="form.open" class="pc-form">
          <input v-model="form.name" class="pc-input" :placeholder="t('技能名称，如：程序员代码风格')" maxlength="40" />
          <input v-model="form.desc" class="pc-input" :placeholder="t('一句话描述（可选）')" maxlength="120" />
          <textarea
            v-model="form.content"
            class="pc-area"
            :placeholder="t('技能提示词：写清楚你希望 AI 遵循的规范、风格、流程。')"
            rows="8"
          ></textarea>
          <div class="pc-form-act">
            <button class="pc-btn" :disabled="saving" @click="submit">{{ saving ? t('保存中…') : t('保存') }}</button>
            <button class="pc-btn ghost" @click="form.open = false">{{ t('取消') }}</button>
          </div>
        </div>
        </Transition>

        <section v-if="installedSkills.length && !form.open">
          <h4 class="pc-sec">{{ t('我的技能（{n}）', { n: String(installedSkills.length) }) }}</h4>
          <div class="pc-grid">
            <div v-for="s in installedSkills" :key="s.id" class="pc-card" :class="{ off: !s.enabled }">
              <div class="pc-ico" :class="grad(s.name)">📘</div>
              <div class="pc-main">
                <b>{{ t(s.name) }}</b>
                <span v-if="s.desc" class="pc-desc" :title="s.desc">{{ t(s.desc) }}</span>
                <span class="pc-use">{{ t('用法：聊天里说「用 {name}：…」，相关任务助手也会自动调用', { name: s.name }) }}</span>
              </div>
              <div class="pc-acts">
                <button class="pc-plus" :title="t('引用到对话')" @click="chatWith(s)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button class="pc-plus" :class="{ on: s.enabled }" :title="s.enabled ? t('点击停用') : t('点击启用')" @click="onToggleSkill(s)">
                  <Icon :name="s.enabled ? 'check' : 'close'" :size="14" />
                </button>
                <button class="pc-plus" :title="t('编辑')" @click="editSkill(s)"><Icon name="edit" :size="14" /></button>
                <button class="pc-plus danger" :title="confirmDel === 'sk:' + s.id ? t('再点一次确认删除') : t('删除')" @click="onDelSkill(s)">
                  <Icon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </section>
        <div v-else-if="!form.open && !imp.open" class="pc-note">
          {{ t('还没有技能。去下面的市场挑一个，或点右上「新建技能」。') }}
        </div>

        <template v-for="g in skillGroups" :key="g.name">
          <section v-if="!form.open">
            <h4 class="pc-sec">{{ t(g.name) }}</h4>
            <div class="pc-grid">
              <div v-for="e in g.items" :key="e.title" class="pc-card">
                <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '📘' }}</div>
                <div class="pc-main">
                  <b>{{ t(e.title) }}</b>
                  <span class="pc-desc">{{ t(e.desc || '') }}</span>
                </div>
                <span v-if="isInstalledSkill(e)" class="pc-installed">{{ t('已安装') }}</span>
                <button class="pc-plus" :class="{ busy: busy['ck:' + e.title] }" :title="isInstalledSkill(e) ? t('引用到对话') : t('安装并引用到对话')" :disabled="busy['ck:' + e.title]" @click="chatWithEntry(e)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button v-if="!isInstalledSkill(e)" class="pc-plus" :class="{ busy: busy['sk:' + e.title] }" :title="busy['sk:' + e.title] ? t('安装中…') : t('安装 ') + e.title" :disabled="busy['sk:' + e.title]" @click="installSkillEntry(e)">
                  <Icon :name="busy['sk:' + e.title] ? 'refresh' : 'plus'" :size="16" />
                </button>
              </div>
            </div>
          </section>
        </template>

        <div v-if="mkt.loading && !form.open" class="pc-note">{{ t('读取市场…') }}</div>
        <div v-else-if="mkt.err && !skillGroups.length && !form.open" class="pc-note">
          {{ localizeServerMessage(mkt.err) }}
          <button class="pc-link" @click="retryMarket">{{ t('重试') }}</button>
          <p v-if="marketSetupHint" class="pc-setup-hint">{{ marketSetupHint }}</p>
        </div>
      </template>

      <!-- ======================== 连接器 ======================== -->
      <template v-else>
        <div class="pc-note left">
          {{ t('连接器是需要你自己的 Key 的在线服务：填一次 Key 就一直能用。本地工具类插件在「插件」页。') }}
        </div>
        <section v-if="presetConnectors.length">
          <h4 class="pc-sec">{{ t('可接入的服务') }}</h4>
          <div class="pc-grid">
            <div v-for="p in presetConnectors" :key="p.id" class="pc-card col">
              <div class="pc-row">
                <div class="pc-ico" :class="grad(p.id)">{{ PRESET_ICON[p.id] || '🔌' }}</div>
                <div class="pc-main">
                  <b>{{ p.title }}</b>
                  <span class="pc-desc">{{ p.desc }}</span>
                </div>
                <span v-if="mcpNames.has(p.name)" class="pc-installed">{{ t('已接入') }}</span>
                <button v-else class="pc-plus" :title="t('接入')" @click="toggleKey(p)">
                  <Icon :name="keyOpen === p.id ? 'close' : 'plus'" :size="16" />
                </button>
              </div>
              <div v-if="keyOpen === p.id && !mcpNames.has(p.name)" class="pc-keyrow">
                <input v-model="keyInput" class="pc-input" :placeholder="p.needs_key" spellcheck="false" />
                <button class="pc-btn" :disabled="busy['key:' + p.id]" @click="savePresetKey(p)">{{ busy['key:' + p.id] ? t('接入中…') : t('接入') }}</button>
              </div>
            </div>
          </div>
        </section>
        <section>
          <h4 class="pc-sec">{{ t('全部连接器') }}</h4>
          <div class="pc-grid">
            <button class="pc-card link" @click="gotoMcp">
              <div class="pc-ico" :class="grad('manage')">🛠️</div>
              <div class="pc-main">
                <b>{{ t('打开 MCP 管理') }}</b>
                <span class="pc-desc">{{ t('查看连接日志、试运行单个工具、手写 JSON 导入更多服务器。') }}</span>
              </div>
              <span class="pc-installed">›</span>
            </button>
          </div>
        </section>
        <section v-if="mcpGroups.length">
          <h4 class="pc-sec">{{ t('市场里的云服务插件') }}</h4>
          <div class="pc-grid">
            <div v-for="e in mcpGroups.flatMap((g) => g.items)" :key="e.title" class="pc-card">
              <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '🔌' }}</div>
              <div class="pc-main">
                <b>{{ e.title }}</b>
                <span class="pc-desc">{{ e.desc }}</span>
              </div>
              <span v-if="isInstalledMcp(e)" class="pc-installed">{{ t('已安装') }}</span>
              <button v-else class="pc-plus" :class="{ busy: busy['mc:' + e.title] }" :title="busy['mc:' + e.title] ? t('安装中…') : t('安装 ') + e.title" :disabled="busy['mc:' + e.title]" @click="installMcpEntry(e)">
                <Icon :name="busy['mc:' + e.title] ? 'refresh' : 'plus'" :size="16" />
              </button>
            </div>
          </div>
        </section>
      </template>
    </div>
  </UiSheet>
</template>

<style scoped>
#pluginCenter {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.pc-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--line);
}
.pc-head h2 {
  font-size: 15px;
  color: var(--txt);
}
.pc-search {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--txt-faint);
  width: 220px;
}
.pc-search input {
  border: none;
  background: transparent;
  outline: none;
  color: var(--txt);
  font-size: 12.5px;
  width: 100%;
}
.pc-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 18px 26px;
  scrollbar-width: thin;
}

/* hero */
.pc-hero {
  position: relative;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 16px;
  padding: 18px 20px;
  background: linear-gradient(135deg, rgba(16, 163, 127, 0.13), rgba(99, 102, 241, 0.11));
  margin-bottom: 6px;
}
.pc-hero-txt h3 {
  font-size: 17px;
  color: var(--txt);
  margin-bottom: 4px;
}
.pc-hero-txt p {
  font-size: 12.5px;
  color: var(--txt-dim);
}
.pc-hero-art span {
  position: absolute;
  filter: saturate(1.1);
  animation: pcFloat 5s ease-in-out infinite alternate;
}
.pc-hero-art span:nth-child(1) { font-size: 34px; right: 26px; top: 12px; transform: rotate(-10deg); }
.pc-hero-art span:nth-child(2) { font-size: 28px; right: 78px; top: 34px; transform: rotate(14deg); animation-delay: -1.2s; }
.pc-hero-art span:nth-child(3) { font-size: 24px; right: 130px; top: 8px; transform: rotate(-6deg); animation-delay: -2.4s; }
.pc-hero-art span:nth-child(4) { font-size: 30px; right: 170px; top: 36px; transform: rotate(8deg); animation-delay: -3.6s; }
@keyframes pcFloat {
  from { translate: 0 -3px; }
  to { translate: 0 4px; }
}
@media (max-width: 760px) {
  .pc-hero-art { display: none; }
}

/* tabs */
.pc-tabs {
  display: flex;
  align-items: center;
  gap: 20px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 4px;
}
.pc-tabs button {
  padding: 10px 2px 9px;
  font-size: 14px;
  color: var(--txt-dim);
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  transition: color 0.15s, border-color 0.15s;
}
.pc-tabs button:hover {
  color: var(--txt);
}
.pc-tabs button.on {
  color: var(--txt);
  border-color: var(--accent);
  font-weight: 600;
}
.pc-tabs-note {
  margin-left: auto;
  font-size: 11px;
  color: var(--txt-faint);
}

/* sections + cards */
.pc-sec {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 700;
  color: var(--txt);
  margin: 16px 0 8px;
}
.pc-manage {
  margin-left: auto;
  font-size: 12px;
  font-weight: 500;
  color: var(--accent-text);
}
.pc-manage:hover {
  text-decoration: underline;
}
.pc-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
}
/* 插件中心是窄抽屉（约 480px），两列会把文字挤成竖排。
   只有宽屏主区域才用两列；抽屉内始终单列。 */
@media (min-width: 1100px) {
  .pc-sheet .pc-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.pc-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  text-align: left;
  transition: border-color 0.15s;
}
.pc-card:hover {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--line));
}
.pc-card.off {
  opacity: 0.55;
}
.pc-card.col {
  flex-direction: column;
}
.pc-card.link {
  cursor: pointer;
  color: var(--txt);
}
.pc-card.link:hover {
  border-color: var(--accent);
}
.pc-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
}
.pc-ico {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  color: #fff;
}
.pc-ico.g0 { background: linear-gradient(135deg, #6366f1, #8b5cf6); }
.pc-ico.g1 { background: linear-gradient(135deg, #0ea5e9, #2563eb); }
.pc-ico.g2 { background: linear-gradient(135deg, #10a37f, #059669); }
.pc-ico.g3 { background: linear-gradient(135deg, #f59e0b, #ea580c); }
.pc-ico.g4 { background: linear-gradient(135deg, #ec4899, #be185d); }
.pc-ico.g5 { background: linear-gradient(135deg, #14b8a6, #0d9488); }
.pc-ico.g6 { background: linear-gradient(135deg, #8b5cf6, #d946ef); }
.pc-ico.g7 { background: linear-gradient(135deg, #64748b, #475569); }
.pc-main {
  flex: 1;
  min-width: 0;
}
.pc-main b {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  color: var(--txt);
  margin-bottom: 3px;
}
.pc-desc {
  font-size: 12px;
  color: var(--txt-faint);
  line-height: 1.55;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.pc-prev {
  display: block;
  font-size: 11px;
  color: var(--txt-faint);
  opacity: 0.8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  margin-top: 3px;
}
.dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}
.dot.running { background: #22c55e; }
.dot.starting { background: #eab308; }
.dot.error { background: #ef4444; }
.dot.stopped { background: #94a3b8; }
.pc-acts {
  flex: none;
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  max-width: 68px;
}
/* 窄抽屉里按钮最多两列，给技能名留足横向空间，避免文字竖排 */
@media (max-width: 1099px) {
  .pc-sheet .pc-acts {
    max-width: 64px;
  }
  .pc-sheet .pc-main b {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}
.pc-plus {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  border: 1px solid var(--line);
  transition: background-color var(--dur-1) var(--ease-out), border-color var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out);
}
.pc-plus:hover {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.pc-plus.on {
  color: var(--accent-text);
  border-color: color-mix(in srgb, var(--accent) 50%, transparent);
}
.pc-plus.danger:hover {
  background: var(--danger, #ef4444);
  border-color: var(--danger, #ef4444);
  color: #fff;
}
.pc-plus:disabled {
  opacity: 0.65;
  cursor: default;
}
.pc-plus:disabled:hover {
  background: transparent;
  border-color: var(--line);
  color: var(--txt-dim);
}
.pc-plus.busy svg {
  animation: pcSpin 0.9s linear infinite;
}
@keyframes pcSpin {
  to {
    transform: rotate(360deg);
  }
}
.pc-use {
  display: block;
  font-size: 11px;
  color: var(--accent-text);
  opacity: 0.9;
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pc-installed {
  flex: none;
  align-self: center;
  font-size: 11.5px;
  color: var(--txt-faint);
  padding: 4px 9px;
  border-radius: 8px;
  background: rgba(var(--w-rgb), 0.06);
}
/* 验活徽标：已验证 / 仅连接 / 验证失败，一眼分清「连上」和「能用」 */
.pc-vfy {
  display: inline-flex;
  align-self: flex-start;
  font-size: 10.5px;
  line-height: 1;
  padding: 3px 6px;
  margin-bottom: 4px;
  border-radius: 6px;
  color: var(--txt-faint);
  background: rgba(var(--w-rgb), 0.06);
  cursor: help;
}
.pc-vfy.ok {
  color: #7ecb8a;
  background: rgba(126, 203, 138, 0.12);
}
.pc-vfy.bad {
  color: #e0786c;
  background: rgba(224, 120, 108, 0.12);
}
.pc-link {
  font-size: 12px;
  color: var(--accent-text);
  margin-top: 4px;
}
.pc-link:hover {
  text-decoration: underline;
}

/* toolbar / forms */
.pc-tb {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin: 12px 0 2px;
}
.pc-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--accent);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 0.16s var(--ease-out, ease-out),
    border-color 0.16s var(--ease-out, ease-out),
    color 0.16s var(--ease-out, ease-out),
    filter 0.16s var(--ease-out, ease-out),
    box-shadow 0.16s var(--ease-out, ease-out),
    transform 0.12s var(--ease-press, ease-out);
}
.pc-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
}
.pc-btn:active:not(:disabled) {
  transform: scale(0.97) translateY(0);
  box-shadow: none;
}
.pc-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.pc-btn:disabled {
  opacity: 0.5;
  cursor: default;
  transform: none;
  box-shadow: none;
}
.pc-btn.ghost {
  background: transparent;
  border: 1px dashed var(--line);
  color: var(--txt-dim);
}
.pc-btn.ghost:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--txt);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  box-shadow: none;
}
.pc-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  margin: 10px 0;
}
.pc-input {
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt);
  font-size: 13px;
  outline: none;
}
.pc-input,
.pc-area {
  transition: border-color 0.18s var(--ease-out, ease-out), box-shadow 0.18s var(--ease-out, ease-out);
}
.pc-input:focus,
.pc-area:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent);
}
.pc-area {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt);
  font-size: 12.5px;
  line-height: 1.7;
  font-family: var(--font-mono);
  resize: vertical;
  min-height: 120px;
  outline: none;
}
.pc-form-act {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.imp-seg {
  --_pad: 4px;
  --_gap: 4px;
  position: relative;
  display: flex;
  gap: var(--_gap);
  padding: var(--_pad);
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  margin-bottom: 4px;
}
.imp-seg-thumb {
  position: absolute;
  top: var(--_pad);
  bottom: var(--_pad);
  left: var(--_pad);
  width: calc((100% - var(--_pad) * 2 - var(--_gap)) / 2);
  border-radius: 9px;
  background: var(--accent);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
  pointer-events: none;
  transition: translate 0.24s var(--ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}
.imp-seg-thumb.right {
  translate: calc(100% + var(--_gap)) 0;
}
.imp-seg button {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 32px;
  border-radius: 9px;
  font-size: 13px;
  color: var(--txt-dim);
  transition: color 0.18s var(--ease-out, ease-out), transform 0.12s var(--ease-press, ease-out);
}
.imp-seg button.on {
  color: #fff;
  font-weight: 600;
}
.imp-seg button:active:not(:disabled) {
  transform: scale(0.97);
}
.pc-form-enter-active,
.pc-form-leave-active {
  transition: opacity 0.18s var(--ease-out, ease-out), transform 0.18s var(--ease-out, ease-out);
}
.pc-form-enter-from,
.pc-form-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
@media (prefers-reduced-motion: reduce) {
  .pc-btn,
  .imp-seg-thumb,
  .imp-seg button,
  .pc-form-enter-active,
  .pc-form-leave-active {
    transition: none !important;
    transform: none !important;
  }
}
.pc-keyrow {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.pc-keyrow .pc-input {
  flex: 1;
  height: 32px;
  font-family: var(--font-mono);
}
.tpl-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin: 10px 0 6px;
}
.tpl-card {
  text-align: left;
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 12px;
  padding: 10px 12px;
  cursor: pointer;
  color: var(--txt);
  transition: border-color 0.15s;
}
.tpl-card:hover {
  border-color: var(--accent);
}
.tpl-card b {
  display: block;
  font-size: 13px;
  margin-bottom: 3px;
}
.tpl-card span {
  font-size: 11.5px;
  color: var(--txt-faint);
}

/* notes */
.pc-note {
  padding: 22px 8px;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--txt-faint);
  text-align: center;
}
.pc-note.left {
  text-align: left;
  padding: 10px 2px 0;
}
.pc-setup-hint {
  margin: 10px auto 0;
  max-width: 520px;
  padding: 9px 12px;
  border: 1px solid rgba(250, 199, 117, 0.35);
  border-radius: 9px;
  color: #fac775;
  font-size: 12px;
  line-height: 1.7;
  text-align: left;
}
.suggest-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  margin-bottom: 6px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
}
</style>
