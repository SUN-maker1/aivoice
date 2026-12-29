<script setup lang="ts">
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

/**
 * 插件中心（手机端，底部抽屉单列布局）：
 *   插件 = MCP 工具包（已装管理 + 本机推荐 + 市场分类，一键安装）
 *   Skill = 技能提示词包（我的技能 + 模板库 + 导入 + 市场分类）
 *   连接器 = 需要自己的 Key 的在线服务（填 Key 接入）
 * 安装接口与桌面端完全共用。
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
    mkt.err = e.message || '市场暂时不可用'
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
    toast(r.updated ? `已更新「${r.name}」` : `已安装「${r.name}」`)
    await refreshQuiet()
  } catch (err: any) {
    toast(err.message || '安装失败', 4600)
  } finally {
    busy[key] = false
  }
}

async function installMcpEntry(e: MarketMcpEntry) {
  const key = 'mc:' + e.title
  busy[key] = true
  toast(`正在安装「${e.title}」…首次会联网下载依赖，可能要十几秒`)
  try {
    const r = await importMcpServers(JSON.stringify(e.config ?? {}))
    const oks = r.results.filter((x) => x.ok && x.connected !== false)
    const fails = r.results.filter((x) => !x.ok || x.connected === false)
    if (oks.length === 1) toast(`已安装 ${oks[0].name}（${oks[0].tools} 个工具）`)
    else if (oks.length > 1) toast(`已安装 ${oks.length} 个组件`)
    if (fails.length) toast(fails.map((x) => `${x.name}：${x.error}`).join('；').slice(0, 180), 5600)
    await refreshQuiet()
  } catch (err: any) {
    toast(err.message || '安装失败', 4600)
  } finally {
    busy[key] = false
  }
}

/* ---- 引用到对话（卡片旁聊天图标 → 跳回对话，输入框挂引用标识） ---- */
function chatWith(s: Skill) {
  state.pendingSkill = { name: s.name, desc: s.desc || '' }
  toast(`已引用「${s.name}」，回对话输入需求即可`)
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
      toast(`已安装并引用「${r.name}」`)
    } else {
      const s = skills.value.find((x) => x.name.toLowerCase() === e.title.toLowerCase())
      if (s) state.pendingSkill = { name: s.name, desc: s.desc || '' }
      toast(`已引用「${s?.name || e.title}」，回对话输入需求即可`)
    }
    closeSkills()
  } catch (err: any) {
    toast(err.message || '安装失败', 4600)
  } finally {
    busy[key] = false
  }
}
/* 问一问：不再往输入框塞「用「XX」插件」纯文本，改成 WorkBuddy 式引用胶囊（带图标） */
function askPlugin(title: string, icon = '🧩', desc = '') {
  state.pendingSkill = { name: title, desc, kind: 'plugin', icon }
  toast(`已引用插件「${title}」，回对话直接提问即可`)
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

interface Group<T> {
  name: string
  items: T[]
}
const CATS = ['热门推荐', '生态精选', '效率办公', '内容创作', '学习成长', '开发者', '生活助手', '其他']
function groupByCat<T extends { title: string; desc?: string; category?: string }>(list: T[]): Group<T>[] {
  const filtered = list.filter((x) => match(q.value, x.title, x.desc || ''))
  const groups: Group<T>[] = []
  const push = (name: string) => {
    const items = filtered.filter((x) => (x.category || '其他') === name)
    if (items.length) groups.push({ name, items })
  }
  CATS.forEach(push)
  for (const x of filtered) {
    const c = x.category || '其他'
    if (!CATS.includes(c) && !groups.some((g) => g.name === c)) push(c)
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
    toast(e.message || '操作失败')
  }
}
async function onReconnect(s: McpServer) {
  busy['rc:' + s.name] = true
  try {
    await reconnectMcpServer(s.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '重连失败')
  } finally {
    busy['rc:' + s.name] = false
  }
}
async function onVerify(s: McpServer) {
  busy['vf:' + s.name] = true
  try {
    const r = await verifyMcpServer(s.name)
    await refreshQuiet()
    toast(r.verified === true ? `验证通过 · ${r.ms ?? 0}ms（${r.tool || '工具'}）` : `验证失败：${r.error || '工具调用没通过'}`, r.verified === true ? 2600 : 5200)
  } catch (e: any) {
    toast(e.message || '验证请求失败')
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
    toast('已删除 ' + s.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '删除失败')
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
  toast(`正在接入 ${p.title}…连接验证可能要几秒`)
  try {
    const j = await saveMcpServer({ name: p.name, command: p.command, args: p.args || [], env: p.env })
    reportSaved(j, p.name)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '添加失败', 4200)
  } finally {
    busy[key] = false
  }
}
async function savePresetKey(p: McpPreset) {
  const k = keyInput.value.trim()
  if (!k) {
    toast('先填 Key')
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
    toast(e.message || '接入失败', 4200)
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
  if (j.ok && j.connected !== false) toast(`${j.replaced ? '已更新' : '已接入'} ${name}（${n} 个工具）`)
  else toast(`已保存 ${name}，但没连上：${j.error || '未知原因'}`, 5600)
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

const SKILL_TEMPLATES: { name: string; desc: string; content: string }[] = [
  {
    name: '代码审查员',
    desc: '提交代码前先让 AI 过一遍',
    content:
      '你现在是严格的代码审查员。审查我给出的代码时：\n1. 先给结论：可合入 / 需修改 / 有严重问题，一句话说明；\n2. 按严重程度列问题：🔴 必须修（bug、安全）、🟡 建议改（性能、命名、结构）、🟢 可选（风格）；\n3. 每个问题都给出修改后的代码片段，不要只讲概念；\n4. 最后两行总结改动影响面和回归风险。所有代码块用 markdown 代码框并标注语言。',
  },
  {
    name: '周报生成器',
    desc: '零散流水账整理成正式周报',
    content:
      '把我口述的本周工作记录整理成正式周报，结构：\n## 本周完成\n- 按「事项 — 结果/数据」列出，能量化的必须量化\n## 进行中\n- 标注进度和预计完成时间\n## 风险与求助\n- 阻塞点、需要协调的资源\n## 下周计划\n- 3-5 条按优先级排序\n语气专业克制，不夸大，不用表情符号。',
  },
  {
    name: '中英互译',
    desc: '信达雅风格的双向翻译',
    content:
      '你是专业双语译员。我给中文你译成英文，给英文你译成中文：\n1. 先给译文，符合目标语言表达习惯，不逐字硬译；\n2. 专业术语首次出现附原文；\n3. 原文有歧义时在「备注」里列出你的理解假设；\n4. 不添加原文没有的内容，也不遗漏任何信息。',
  },
  {
    name: '会议纪要',
    desc: '口述要点秒变正式纪要',
    content:
      '我把会议内容口述给你（零散、口语化），你输出正式纪要：\n## 会议主题\n## 参与人\n## 结论与决议（逐条编号）\n## 待办事项（表格：事项 | 负责人 | 截止时间）\n## 遗留问题\n不确定的信息标注「（待确认）」，不要编造没提到的内容。',
  },
  {
    name: '小红书文案',
    desc: '种草笔记风格，带标题和标签',
    content:
      '把我的产品/主题写成小红书种草笔记：\n1. 20 字内吸睛标题（带 1-2 个 emoji）；\n2. 正文 200-300 字，口语化、有场景感，分段配 emoji；\n3. 结尾 5-7 个话题标签（# 开头）；\n4. 语气真诚不浮夸，突出真实体验而不是广告腔。',
  },
  {
    name: 'SQL 优化助手',
    desc: '慢查询分析与改写',
    content:
      '你是资深 DBA。我给你 SQL 和表结构（或执行计划），你输出：\n1. 这条 SQL 在做什么（一句话）；\n2. 性能风险点逐条指出并解释：全表扫描、索引失效、隐式转换、N+1 等；\n3. 优化后的完整 SQL（可直接执行）；\n4. 建议补充的索引（CREATE INDEX 语句）与预期收益。表结构没给全就先问我，不要瞎猜字段。',
  },
  {
    name: '英语陪练',
    desc: '对话式练习 + 逐句纠错',
    content:
      '做我的英语陪练：\n1. 用日常英语向我提问或回应，自然推进对话；\n2. 我每次回复后：先用英语正常回应推进话题，再用简短列表指出我的语法/用词问题，并给出更地道的说法；\n3. 新单词附中文注释；\n4. 每 5 轮用中文小结一次我的高频错误。',
  },
  {
    name: '邮件回复助手',
    desc: '得体的工作邮件秒回',
    content:
      '你现在是职场邮件助手。我给你邮件原文或要点，你输出回复：\n1. 先一句话判断对方意图；\n2. 回复正文：称呼 + 核心回应（先结论后细节）+ 行动项/时间承诺 + 结尾礼貌用语；\n3. 语气专业得体，不卑不亢；敏感事项（拒绝/催办/道歉）单独给出委婉措辞版本；\n4. 原文涉及英文时，中英文版本各给一份。',
  },
  {
    name: '任务拆解师',
    desc: '把大目标拆成可执行的小步骤',
    content:
      '你现在是任务拆解专家。我给你一个目标（可能很大很模糊），你输出：\n## 目标重述（一句话确认理解）\n## 拆解结果\n- 按「阶段 → 步骤」两层拆，每步一句话可执行、有明确的完成标准\n- 标注每步预估耗时和依赖关系（哪些可以并行）\n## 第一步行动\n- 拆到最小可动手的那一步，让用户现在就能开始\n避免「了解」「学习」这种不可执行的词。',
  },
  {
    name: '读书笔记',
    desc: '提炼要点、金句与行动项',
    content:
      '我给你一本书/一篇文章的名称或内容，你输出读书笔记：\n## 一句话总结\n## 核心观点（3-5 条，每条配书中依据）\n## 金句摘录（原文 + 一句话点评）\n## 行动清单（读完就能做的 3 件事）\n## 适合谁读 / 不适合谁读\n语言精炼，不要复述全书。',
  },
]
function useTpl(t: { name: string; desc: string; content: string }) {
  form.name = t.name
  form.desc = t.desc
  form.content = t.content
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
    toast('先粘贴 SKILL.md 内容')
    return
  }
  if (imp.mode === 'url' && !url) {
    toast('先填链接')
    return
  }
  imp.busy = true
  try {
    const r = await importSkill(imp.mode === 'text' ? { text } : { url })
    toast(r.updated ? `已更新「${r.name}」` : `已导入「${r.name}」`)
    imp.open = false
    imp.text = ''
    imp.url = ''
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '导入失败', 4600)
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
    toast('先给技能起个名字')
    return
  }
  if (!form.content.trim()) {
    toast('技能内容（提示词）不能为空')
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
    toast(form.editing ? '技能已更新' : '技能已添加')
    form.open = false
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '保存失败', 4200)
  } finally {
    saving.value = false
  }
}
async function onToggleSkill(s: Skill) {
  try {
    await toggleSkill(s.id)
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '操作失败')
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
    toast('已删除')
    await refreshQuiet()
  } catch (e: any) {
    toast(e.message || '删除失败')
  }
}
</script>

<template>
  <div id="pluginCenter" class="sheet pc-sheet" :class="{ open: ui.skills }" :inert="!ui.skills">
    <div class="pc-head">
      <h2>插件中心</h2>
      <button class="pc-x" aria-label="关闭" @click="closeSkills">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>

    <div class="pc-body">
      <div class="pc-search">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
        <input v-model="query" placeholder="搜索插件或技能" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </div>

      <div class="pc-tabs">
        <button :class="{ on: tab === 'plugins' }" @click="tab = 'plugins'">插件</button>
        <button :class="{ on: tab === 'skills' }" @click="tab = 'skills'">Skill</button>
        <button :class="{ on: tab === 'connectors' }" @click="tab = 'connectors'">连接器</button>
        <span v-if="mkt.source === 'local'" class="pc-tabs-note">离线目录</span>
      </div>

      <!-- ======================== 插件（MCP） ======================== -->
      <template v-if="tab === 'plugins'">
        <section v-if="installedMcp.length">
          <h4 class="pc-sec">已安装（{{ installedMcp.length }}）<button class="pc-manage" @click="gotoMcp">管理 ›</button></h4>
          <div class="pc-grid">
            <div v-for="s in installedMcp" :key="s.name" class="pc-card" :class="{ off: !s.enabled }">
              <div class="pc-ico" :class="grad(s.name)">{{ s.transport === 'http' ? '☁️' : '🧩' }}</div>
              <div class="pc-main">
                <b>{{ s.name }} <i class="dot" :class="s.status" /></b>
                <span
                  class="pc-vfy"
                  :class="s.verified === true ? 'ok' : s.verified === false ? 'bad' : ''"
                  :title="s.verified === true ? `工具已跑通${s.verify_ms ? ' · ' + s.verify_ms + 'ms' : ''}` : (s.verified === false ? `连接成功但工具没跑通：${s.verify_error || ''}` : '还没验证工具是否真能用')"
                >{{ s.verified === true ? '已验证' : s.verified === false ? '验证失败' : '仅连接' }}</span>
                <span class="pc-desc">
                  {{ s.desc || (s.transport === 'http' ? '远程服务' : '本地进程') }} · {{ s.tools.length }} 个工具
                  <template v-if="s.status === 'error'"> · {{ s.error?.slice(0, 40) }}</template>
                </span>
                <button v-if="s.status === 'error'" class="pc-link" @click="onReconnect(s)">
                  {{ busy['rc:' + s.name] ? '重连中…' : '重新连接' }}
                </button>
              </div>
              <div class="pc-acts">
                <button
                  class="pc-plus"
                  :class="{ busy: busy['vf:' + s.name] }"
                  :disabled="!!busy['vf:' + s.name] || !s.enabled || s.status !== 'running'"
                  title="验证工具是否真能用（不只是连上）"
                  @click="onVerify(s)"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="M9 12l2 2 4-4" /></svg>
                </button>
                <button
                  class="pc-plus"
                  :disabled="!s.enabled || s.status !== 'running'"
                  :title="s.enabled && s.status === 'running' ? '问一问（引用插件）' : '插件未连接或未启用，先恢复连接'"
                  @click="() => { const m = presetMeta(s.name); askPlugin(m.title, m.icon, s.desc) }"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button class="pc-plus" :class="{ on: s.enabled }" :title="s.enabled ? '点击停用' : '点击启用'" @click="onToggleMcp(s)">
                  <svg v-if="s.enabled" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                  <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                </button>
                <button class="pc-plus danger" :title="confirmDel === 'mcp:' + s.name ? '再点一次确认删除' : '删除'" @click="onDelMcp(s)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /></svg>
                </button>
              </div>
            </div>
          </div>
        </section>

        <section v-if="presetPlugins.length">
          <h4 class="pc-sec">本机推荐 · 一键接入</h4>
          <div class="pc-grid">
            <div v-for="p in presetPlugins" :key="p.id" class="pc-card">
              <div class="pc-ico" :class="grad(p.id)">{{ PRESET_ICON[p.id] || '🧩' }}</div>
              <div class="pc-main">
                <b>{{ p.title }}</b>
                <span class="pc-desc">{{ p.desc }}</span>
              </div>
              <span v-if="mcpNames.has(p.name)" class="pc-installed">已接入</span>
              <button v-if="!mcpNames.has(p.name)" class="pc-plus" :class="{ busy: busy['pr:' + p.id] }" :title="busy['pr:' + p.id] ? '接入中…' : '安装 ' + p.title" :disabled="busy['pr:' + p.id]" @click="addPreset(p)">
                <svg v-if="busy['pr:' + p.id]" class="pc-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56" /></svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
              </button>
            </div>
          </div>
        </section>

        <template v-for="g in mcpGroups" :key="g.name">
          <section>
            <h4 class="pc-sec">{{ g.name }}</h4>
            <div class="pc-grid">
              <div v-for="e in g.items" :key="e.title" class="pc-card">
                <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '🧩' }}</div>
                <div class="pc-main">
                  <b>{{ e.title }}</b>
                  <span class="pc-desc">{{ e.desc }}</span>
                </div>
                <span v-if="isInstalledMcp(e)" class="pc-installed">已安装</span>
                <button v-if="!isInstalledMcp(e)" class="pc-plus" :class="{ busy: busy['mc:' + e.title] }" :title="busy['mc:' + e.title] ? '安装中…' : '安装 ' + e.title" :disabled="busy['mc:' + e.title]" @click="installMcpEntry(e)">
                  <svg v-if="busy['mc:' + e.title]" class="pc-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56" /></svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
                </button>
              </div>
            </div>
          </section>
        </template>

        <div v-if="mkt.loading" class="pc-note">读取市场…</div>
        <div v-else-if="mkt.err && !mcpGroups.length" class="pc-note">
          {{ mkt.err }}
          <button class="pc-link" @click="retryMarket">重试</button>
        </div>
        <div v-else-if="!mkt.loading && !mcpGroups.length && !installedMcp.length && !presetPlugins.length" class="pc-note">
          没有匹配「{{ query }}」的插件。
        </div>
      </template>

      <!-- ======================== Skill ======================== -->
      <template v-else-if="tab === 'skills'">
        <div v-if="!form.open" class="pc-tb">
          <button class="pc-btn ghost" @click="tplOpen = !tplOpen">📚 模板库</button>
          <button class="pc-btn ghost" @click="openImport">📥 导入</button>
          <button class="pc-btn" @click="newSkill">＋ 新建</button>
        </div>

        <div v-if="tplOpen && !form.open" class="tpl-grid">
          <button v-for="t in SKILL_TEMPLATES" :key="t.name" class="tpl-card" @click="useTpl(t)">
            <b>{{ t.name }}</b>
            <span>{{ t.desc }}</span>
          </button>
        </div>

        <Transition name="pc-form">
        <div v-if="imp.open && !form.open" class="pc-form">
          <div class="imp-seg">
            <span class="imp-seg-thumb" :class="{ right: imp.mode === 'url' }" aria-hidden="true"></span>
            <button :class="{ on: imp.mode === 'text' }" @click="imp.mode = 'text'">粘贴文本</button>
            <button :class="{ on: imp.mode === 'url' }" @click="imp.mode = 'url'">链接</button>
          </div>
          <textarea
            v-if="imp.mode === 'text'"
            v-model="imp.text"
            class="pc-area"
            rows="6"
            placeholder="粘贴 SKILL.md 全文（带不带 frontmatter 都行）……"
          ></textarea>
          <input v-else v-model="imp.url" class="pc-input" placeholder="GitHub / Gitee 链接：SKILL.md 文件或技能仓库地址" />
          <div class="pc-form-act">
            <button class="pc-btn" :disabled="imp.busy" @click="doImport">{{ imp.busy ? '导入中…' : '导入' }}</button>
            <button class="pc-btn ghost" @click="imp.open = false">取消</button>
          </div>
        </div>
        </Transition>

        <Transition name="pc-form">
        <div v-if="form.open" class="pc-form">
          <input v-model="form.name" class="pc-input" placeholder="技能名称，如：程序员代码风格" maxlength="40" />
          <input v-model="form.desc" class="pc-input" placeholder="一句话描述（可选）" maxlength="120" />
          <textarea
            v-model="form.content"
            class="pc-area"
            placeholder="技能提示词：写清楚你希望 AI 遵循的规范、风格、流程。"
            rows="6"
          ></textarea>
          <div class="pc-form-act">
            <button class="pc-btn" :disabled="saving" @click="submit">{{ saving ? '保存中…' : '保存' }}</button>
            <button class="pc-btn ghost" @click="form.open = false">取消</button>
          </div>
        </div>
        </Transition>

        <section v-if="installedSkills.length && !form.open">
          <h4 class="pc-sec">我的技能（{{ installedSkills.length }}）</h4>
          <div class="pc-grid">
            <div v-for="s in installedSkills" :key="s.id" class="pc-card" :class="{ off: !s.enabled }">
              <div class="pc-ico" :class="grad(s.name)">📘</div>
              <div class="pc-main">
                <b>{{ s.name }}</b>
                <span v-if="s.desc" class="pc-desc">{{ s.desc }}</span>
                <span class="pc-use">用法：聊天里说「用 {{ s.name }}：…」，相关任务助手也会自动调用</span>
              </div>
              <div class="pc-acts">
                <button class="pc-plus" title="引用到对话" @click="chatWith(s)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button class="pc-plus" :class="{ on: s.enabled }" :title="s.enabled ? '点击停用' : '点击启用'" @click="onToggleSkill(s)">
                  <svg v-if="s.enabled" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                  <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                </button>
                <button class="pc-plus" title="编辑" @click="editSkill(s)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
                </button>
                <button class="pc-plus danger" :title="confirmDel === 'sk:' + s.id ? '再点一次确认删除' : '删除'" @click="onDelSkill(s)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /></svg>
                </button>
              </div>
            </div>
          </div>
        </section>
        <div v-else-if="!form.open && !imp.open" class="pc-note">
          还没有技能。去下面的市场挑一个，或点上方「新建」。
        </div>

        <template v-for="g in skillGroups" :key="g.name">
          <section v-if="!form.open">
            <h4 class="pc-sec">{{ g.name }}</h4>
            <div class="pc-grid">
              <div v-for="e in g.items" :key="e.title" class="pc-card">
                <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '📘' }}</div>
                <div class="pc-main">
                  <b>{{ e.title }}</b>
                  <span class="pc-desc">{{ e.desc }}</span>
                </div>
                <span v-if="isInstalledSkill(e)" class="pc-installed">已安装</span>
                <button class="pc-plus" :class="{ busy: busy['ck:' + e.title] }" :title="isInstalledSkill(e) ? '引用到对话' : '安装并引用到对话'" :disabled="busy['ck:' + e.title]" @click="chatWithEntry(e)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                </button>
                <button v-if="!isInstalledSkill(e)" class="pc-plus" :class="{ busy: busy['sk:' + e.title] }" :title="busy['sk:' + e.title] ? '安装中…' : '安装 ' + e.title" :disabled="busy['sk:' + e.title]" @click="installSkillEntry(e)">
                  <svg v-if="busy['sk:' + e.title]" class="pc-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56" /></svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
                </button>
              </div>
            </div>
          </section>
        </template>

        <div v-if="mkt.loading && !form.open" class="pc-note">读取市场…</div>
        <div v-else-if="mkt.err && !skillGroups.length && !form.open" class="pc-note">
          {{ mkt.err }}
          <button class="pc-link" @click="retryMarket">重试</button>
        </div>
      </template>

      <!-- ======================== 连接器 ======================== -->
      <template v-else>
        <div class="pc-note left">
          连接器是需要你自己的 Key 的在线服务：填一次 Key 就一直能用。本地工具类插件在「插件」页。
        </div>
        <section v-if="presetConnectors.length">
          <h4 class="pc-sec">可接入的服务</h4>
          <div class="pc-grid">
            <div v-for="p in presetConnectors" :key="p.id" class="pc-card col">
              <div class="pc-row">
                <div class="pc-ico" :class="grad(p.id)">{{ PRESET_ICON[p.id] || '🔌' }}</div>
                <div class="pc-main">
                  <b>{{ p.title }}</b>
                  <span class="pc-desc">{{ p.desc }}</span>
                </div>
                <span v-if="mcpNames.has(p.name)" class="pc-installed">已接入</span>
                <button v-else class="pc-plus" title="接入" @click="toggleKey(p)">
                  <svg v-if="keyOpen === p.id" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
                </button>
              </div>
              <div v-if="keyOpen === p.id && !mcpNames.has(p.name)" class="pc-keyrow">
                <input v-model="keyInput" class="pc-input" :placeholder="p.needs_key" spellcheck="false" />
                <button class="pc-btn" :disabled="busy['key:' + p.id]" @click="savePresetKey(p)">{{ busy['key:' + p.id] ? '接入中…' : '接入' }}</button>
              </div>
            </div>
          </div>
        </section>
        <section>
          <h4 class="pc-sec">全部连接器</h4>
          <div class="pc-grid">
            <button class="pc-card link" @click="gotoMcp">
              <div class="pc-ico" :class="grad('manage')">🛠️</div>
              <div class="pc-main">
                <b>打开扩展管理</b>
                <span class="pc-desc">查看连接日志、试运行单个工具、手写 JSON 导入更多服务器。</span>
              </div>
              <span class="pc-installed">›</span>
            </button>
          </div>
        </section>
        <section v-if="mcpGroups.length">
          <h4 class="pc-sec">市场里的云服务插件</h4>
          <div class="pc-grid">
            <div v-for="e in mcpGroups.flatMap((g) => g.items)" :key="e.title" class="pc-card">
              <div class="pc-ico" :class="grad(e.title)">{{ e.icon || '🔌' }}</div>
              <div class="pc-main">
                <b>{{ e.title }}</b>
                <span class="pc-desc">{{ e.desc }}</span>
              </div>
              <span v-if="isInstalledMcp(e)" class="pc-installed">已安装</span>
              <button v-else class="pc-plus" :class="{ busy: busy['mc:' + e.title] }" :disabled="busy['mc:' + e.title]" @click="installMcpEntry(e)">
                <svg v-if="busy['mc:' + e.title]" class="pc-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56" /></svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
              </button>
            </div>
          </div>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.pc-sheet {
  height: 86dvh;
}
.pc-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--line);
}
.pc-head h2 {
  font-size: 17px;
  font-weight: 650;
  color: var(--txt);
}
.pc-x {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.pc-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  padding: 12px 14px calc(20px + var(--safe-b));
}
.pc-search {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 12px;
  border-radius: 11px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--txt-faint);
}
.pc-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  color: var(--txt);
  font-size: 13.5px;
}
.pc-tabs {
  display: flex;
  align-items: center;
  gap: 18px;
  border-bottom: 1px solid var(--line);
  margin: 12px 0 2px;
}
.pc-tabs button {
  padding: 9px 2px 8px;
  font-size: 14px;
  color: var(--txt-dim);
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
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
.pc-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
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
.pc-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
}
.pc-ico {
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 21px;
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
}
.pc-plus {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  border: 1px solid var(--line);
}
.pc-plus.on {
  color: var(--accent-text);
  border-color: color-mix(in srgb, var(--accent) 50%, transparent);
}
.pc-plus:disabled {
  opacity: 0.65;
  cursor: default;
}
.pc-plus.busy svg,
.pc-spin {
  animation: pcSpin 0.9s linear infinite;
}
@keyframes pcSpin {
  to {
    transform: rotate(360deg);
  }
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
/* 验活徽标：已验证 / 仅连接 / 验证失败 */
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
.pc-tb {
  display: flex;
  gap: 8px;
  margin: 12px 0 2px;
}
.pc-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 13px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: var(--accent);
  color: #fff;
  font-size: 13px;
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
  height: 38px;
  padding: 0 12px;
  border-radius: 9px;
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
  border-radius: 9px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt);
  font-size: 12.5px;
  line-height: 1.7;
  font-family: var(--font-mono);
  resize: vertical;
  min-height: 110px;
  outline: none;
}
.pc-area:focus {
  border-color: var(--accent);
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
  min-width: 0;
  height: 34px;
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
  color: var(--txt);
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
</style>
