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
  type Skill,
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
        <span class="ss-hint">启用的技能会注入每轮对话，让 AI 长期按某种规范 / 风格 / 流程行事。</span>
        <button class="ss-add" @click="newSkill"><Icon name="plus" :size="14" />新建技能</button>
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
      <p class="ss-hint">
        MCP 连接器让助手接入外部工具（本地文件、地图、GitHub、数据库……）。支持一键预设、手动添加，以及粘贴
        Claude Desktop / Cursor / VS Code 的配置 JSON 批量导入。管理界面在设置页的「扩展」标签。
      </p>
      <div class="ss-mcp-stat">
        当前已启用并在线：<b>{{ mcpCount }}</b> 个连接器
      </div>
      <button class="ss-btn" @click="openMcp">打开 MCP 管理（设置 → 扩展）</button>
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
</style>
