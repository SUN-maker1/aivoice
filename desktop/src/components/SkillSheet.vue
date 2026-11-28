<script setup lang="ts">
import { onUnmounted, reactive, ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import {
  closeSkills,
  loadSkills,
  saveSkill,
  toggleSkill,
  delSkill,
  openSettings,
  loadMcp,
  importSkill,
  loadMarket,
  type Skill,
  type MarketSkillEntry,
} from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'
import Icon from './Icon.vue'

/**
 * 插件 & Skill 中心（侧栏底部入口，WorkBuddy 式）：
 *   技能：用户自定义提示词包，启用后注入每轮对话的 system prompt
 *   连接器：MCP 外部工具（管理界面在设置页「扩展」，这里给入口和在线状态）
 */

const sheetEl = () => document.getElementById('skillSheet')
const { down: onHeadDown } = useSheetDrag(sheetEl, closeSkills)

const tab = ref<'skills' | 'mcp'>('skills')
const list = ref<Skill[]>([])
const loading = ref(false)
const mcpCount = ref(0)
const form = reactive({ open: false, editing: '', name: '', desc: '', content: '' })
const saving = ref(false)
const confirmDel = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => ui.skills,
  (open) => {
    if (open) {
      tab.value = 'skills'
      void refresh()
    } else if (confirmTimer) {
      clearTimeout(confirmTimer)
      confirmTimer = null
    }
  },
)

async function refresh() {
  loading.value = true
  try {
    list.value = await loadSkills()
  } catch {
    /* 静默 */
  } finally {
    loading.value = false
  }
  try {
    mcpCount.value = (await loadMcp()).filter((s) => s.enabled && s.status === 'running').length
  } catch {
    /* 静默 */
  }
}

function newSkill() {
  form.open = true
  form.editing = ''
  form.name = ''
  form.desc = ''
  form.content = ''
}

/* ---- 技能模板库：点卡片套用到表单，改改就能用（ZCode 市场式） ---- */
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
const tplOpen = ref(false)
function useTpl(t: { name: string; desc: string; content: string }) {
  form.name = t.name
  form.desc = t.desc
  form.content = t.content
  form.editing = ''
  form.open = true
  tplOpen.value = false
}

/* ---- 导入：粘贴 SKILL.md 全文 / 链接 / 市场 ---- */
const imp = reactive({ open: false, mode: 'text' as 'text' | 'url' | 'market', text: '', url: '', busy: false })
const mkt = reactive({ loading: false, err: '', skills: [] as MarketSkillEntry[] })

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
    await refresh()
  } catch (e: any) {
    toast(e.message || '导入失败', 4600)
  } finally {
    imp.busy = false
  }
}

async function ensureMarket() {
  if (mkt.skills.length || mkt.loading) return
  mkt.loading = true
  mkt.err = ''
  try {
    const r = await loadMarket()
    mkt.skills = r.skills || []
  } catch (e: any) {
    mkt.err = e.message || '市场暂时不可用'
  } finally {
    mkt.loading = false
  }
}

async function installMkt(e: MarketSkillEntry) {
  imp.busy = true
  try {
    const r = await importSkill({ url: e.url })
    toast(r.updated ? `已更新「${r.name}」` : `已安装「${r.name}」`)
    await refresh()
  } catch (err: any) {
    toast(err.message || '安装失败', 4600)
  } finally {
    imp.busy = false
  }
}

watch(
  () => imp.mode,
  (m) => {
    if (m === 'market') void ensureMarket()
  },
)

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
    await refresh()
  } catch (e: any) {
    toast(e.message || '保存失败', 4200)
  } finally {
    saving.value = false
  }
}

async function toggle(s: Skill) {
  try {
    await toggleSkill(s.id)
    await refresh()
  } catch (e: any) {
    toast(e.message || '操作失败')
  }
}

async function remove(s: Skill) {
  if (confirmDel.value !== s.id) {
    confirmDel.value = s.id
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 2600)
    return
  }
  clearTimeout(confirmTimer ? confirmTimer : undefined)
  confirmTimer = null
  confirmDel.value = ''
  try {
    await delSkill(s.id)
    toast('已删除')
    await refresh()
  } catch (e: any) {
    toast(e.message || '删除失败')
  }
}

function openMcp() {
  closeSkills()
  openSettings(false, 'mcp')
}

onUnmounted(() => {
  if (confirmTimer) clearTimeout(confirmTimer)
})
</script>

<template>
  <div id="skillSheet" class="sheet" :class="{ open: ui.skills }" :inert="!ui.skills">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closeSkills">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>插件 &amp; Skill</h2>
      <span style="width: 32px"></span>
    </div>

    <div class="ss-tabs">
      <button :class="{ on: tab === 'skills' }" @click="tab = 'skills'">技能</button>
      <button :class="{ on: tab === 'mcp' }" @click="tab = 'mcp'">连接器（MCP）</button>
    </div>

    <!-- 技能 -->
    <div v-if="tab === 'skills'" class="ss-body">
      <div v-if="!form.open" class="ss-toolbar">
        <div class="ss-ops" style="margin-left: auto">
          <button class="ss-add ghost" @click="tplOpen = !tplOpen">📚 模板库</button>
          <button class="ss-add ghost" @click="openImport">📥 导入</button>
          <button class="ss-add" @click="newSkill"><Icon name="plus" :size="14" />新建技能</button>
        </div>
      </div>

      <div v-if="tplOpen && !form.open" class="tpl-grid">
        <button v-for="t in SKILL_TEMPLATES" :key="t.name" class="tpl-card" @click="useTpl(t)">
          <b>{{ t.name }}</b>
          <span>{{ t.desc }}</span>
        </button>
      </div>

      <div v-if="imp.open && !form.open" class="ss-form">
        <div class="imp-seg">
          <button :class="{ on: imp.mode === 'text' }" @click="imp.mode = 'text'">粘贴文本</button>
          <button :class="{ on: imp.mode === 'url' }" @click="imp.mode = 'url'">链接</button>
          <button :class="{ on: imp.mode === 'market' }" @click="imp.mode = 'market'">市场</button>
        </div>
        <textarea
          v-if="imp.mode === 'text'"
          v-model="imp.text"
          class="ss-area"
          rows="9"
          placeholder="粘贴 SKILL.md 全文（带不带 frontmatter 都行）……"
        ></textarea>
        <input
          v-else-if="imp.mode === 'url'"
          v-model="imp.url"
          class="ss-input"
          placeholder="GitHub / Gitee 链接：SKILL.md 文件或技能仓库地址"
        />
        <template v-else>
          <div v-if="mkt.loading" class="ss-note">读取市场…</div>
          <div v-else-if="mkt.err" class="ss-note">
            {{ mkt.err }}
            <button class="ss-btn ghost" @click="mkt.skills = []; ensureMarket()">重试</button>
          </div>
          <div v-else-if="!mkt.skills.length" class="ss-note">市场还没有上架技能。</div>
          <template v-else>
            <div v-for="e in mkt.skills" :key="e.url" class="ss-item">
              <div class="ss-item-main">
                <b>{{ e.title }}</b>
                <span v-if="e.desc" class="ss-desc">{{ e.desc }}</span>
              </div>
              <button class="ss-btn" :disabled="imp.busy" @click="installMkt(e)">安装</button>
            </div>
          </template>
        </template>
        <div v-if="imp.mode !== 'market'" class="ss-form-act">
          <button class="ss-btn" :disabled="imp.busy" @click="doImport">{{ imp.busy ? '导入中…' : '导入' }}</button>
          <button class="ss-btn ghost" @click="imp.open = false">取消</button>
        </div>
        <div v-else class="ss-form-act">
          <button class="ss-btn ghost" @click="imp.open = false">收起</button>
        </div>
      </div>

      <div v-if="form.open" class="ss-form">
        <input v-model="form.name" class="ss-input" placeholder="技能名称，如：程序员代码风格" maxlength="40" />
        <input v-model="form.desc" class="ss-input" placeholder="一句话描述（可选）" maxlength="120" />
        <textarea
          v-model="form.content"
          class="ss-area"
          placeholder="技能提示词：写清楚你希望 AI 遵循的规范、风格、流程。比如「所有代码块用深色 IDE 卡展示；解释代码时先给结论再给细节；涉及修改文件时先列出改动点再动手。」"
          rows="9"
        ></textarea>
        <div class="ss-form-act">
          <button class="ss-btn" :disabled="saving" @click="submit">{{ saving ? '保存中…' : '保存' }}</button>
          <button class="ss-btn ghost" @click="form.open = false">取消</button>
        </div>
      </div>

      <div v-else class="ss-list">
        <div v-if="loading" class="ss-note">读取技能…</div>
        <div v-else-if="!list.length" class="ss-note">
          还没有技能。点右上「新建技能」添加第一个，比如「代码评审规范」「回答风格」「项目技术栈约定」。
        </div>
        <div v-for="s in list" :key="s.id" class="ss-item" :class="{ off: !s.enabled }">
          <div class="ss-item-main">
            <b>{{ s.name }}</b>
            <span v-if="s.desc" class="ss-desc">{{ s.desc }}</span>
            <span class="ss-prev">{{ s.content.slice(0, 80) }}{{ s.content.length > 80 ? '…' : '' }}</span>
          </div>
          <button class="ss-ico" :class="{ on: s.enabled }" :title="s.enabled ? '点击停用' : '点击启用'" @click="toggle(s)">
            <Icon :name="s.enabled ? 'check' : 'close'" :size="14" />
          </button>
          <button class="ss-ico" title="编辑" @click="editSkill(s)"><Icon name="edit" :size="14" /></button>
          <button class="ss-ico danger" :title="confirmDel === s.id ? '再点一次确认删除' : '删除'" @click="remove(s)">
            <Icon name="trash" :size="14" />
          </button>
        </div>
      </div>
    </div>

    <!-- 连接器（MCP） -->
    <div v-else class="ss-body">
      <div class="ss-mcp-stat">
        当前已启用并在线：<b>{{ mcpCount }}</b> 个连接器
      </div>
      <button class="ss-btn" @click="openMcp">打开 MCP 管理</button>
    </div>
  </div>
</template>

<style scoped>
.ss-tabs {
  flex: none;
  display: flex;
  gap: 6px;
  padding: 10px 18px 0;
}
.ss-tabs button {
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 13px;
  color: var(--txt-dim);
}
.ss-tabs button:hover {
  color: var(--txt);
}
.ss-tabs button.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
  font-weight: 600;
}
.ss-body {
  padding: 12px 18px 18px;
  max-height: 62vh;
  overflow-y: auto;
  scrollbar-width: thin;
}
.ss-toolbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.imp-seg {
  display: flex;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  margin-bottom: 12px;
}
.imp-seg button {
  flex: 1;
  min-width: 0;
  height: 34px;
  border-radius: 9px;
  font-size: 13.5px;
  color: var(--txt-dim);
  transition: background 0.18s, color 0.18s;
}
.imp-seg button.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.ss-hint {
  font-size: 12px;
  line-height: 1.7;
  color: var(--txt-faint);
}
.ss-add {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
}
.ss-add:hover {
  filter: brightness(1.08);
}

/* 表单 */
.ss-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
}
.ss-input {
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--sheet, var(--bg-soft, transparent));
  color: var(--txt);
  font-size: 13px;
  outline: none;
}
.ss-input:focus {
  border-color: var(--accent);
}
.ss-area {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt);
  font-size: 12.5px;
  line-height: 1.7;
  font-family: var(--font-mono);
  resize: vertical;
  min-height: 140px;
  outline: none;
}
.ss-area:focus {
  border-color: var(--accent);
}
.ss-form-act {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.ss-btn {
  height: 32px;
  padding: 0 16px;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
}
.ss-btn:hover {
  filter: brightness(1.08);
}
.ss-btn.ghost {
  background: transparent;
  color: var(--txt-dim);
  border: 1px solid var(--line);
}
.ss-btn.ghost:hover {
  color: var(--txt);
  filter: none;
  background: rgba(var(--w-rgb), 0.06);
}

/* 列表 */
.ss-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ss-note {
  padding: 18px 8px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--txt-faint);
  text-align: center;
}
.ss-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.ss-item.off {
  opacity: 0.55;
}
.ss-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ss-item-main b {
  font-size: 13px;
  color: var(--txt);
}
.ss-desc {
  font-size: 11.5px;
  color: var(--txt-faint);
}
.ss-prev {
  font-size: 11px;
  color: var(--txt-faint);
  opacity: 0.8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}
.ss-ico {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.ss-ico:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.ss-ico.on {
  color: var(--accent-text);
}
.ss-ico.danger:hover {
  color: var(--danger);
}

/* 连接器页 */
.ss-mcp {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ss-mcp-stat {
  font-size: 13px;
  color: var(--txt-dim);
}
.ss-mcp-stat b {
  color: var(--accent-text);
  font-size: 15px;
}
.ss-ops {
  display: flex;
  gap: 8px;
  flex: none;
}
.ss-add.ghost {
  background: transparent;
  border: 1px dashed var(--line);
  color: var(--txt-dim);
}
.ss-add.ghost:hover {
  border-color: var(--accent);
  color: var(--txt);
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
.tpl-note {
  grid-column: 1 / -1;
  font-size: 11.5px;
  color: var(--txt-faint);
}
</style>
