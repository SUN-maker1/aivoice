<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { OfficeCharacter, OfficeMeta } from '../lib/officeTypes'
import { createOfficeCharacter, updateOfficeCharacter } from '../lib/officeApi'
import { createWorkspace, pickFolderNative } from '../lib/api'
import { toast } from '../lib/state'
import Icon from './Icon.vue'
import { formatScopeText, parseScopeText } from '../lib/officeCollab'
import { buildCharacterRecipe, safeRecipeFilename, OFFICE_DEPT_PRESETS } from '../lib/officePhase3'
import OfficeAvatarPreview from './OfficeAvatarPreview.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import OfficeFaceMaker from './OfficeFaceMaker.vue'
import type { SpriteMood } from '../lib/officeSprites'
import { defaultFaceParams, normalizeOfficeAvatar, randomFaceParams, randomHairParams } from '../lib/officeAvatarParts'

const props = defineProps<{
  mode: 'create' | 'edit'
  initial?: OfficeCharacter | null
  defaultDesk?: number | null
  meta: OfficeMeta
  existing: OfficeCharacter[]
  initialStep?: number
  initialLookTab?: 'face' | 'outfit' | 'info'
}>()

const emit = defineEmits<{
  close: []
  saved: [character: OfficeCharacter, isCreate: boolean]
}>()

const PALETTES = [
  { shirt: '#e06d53', accent: '#ffd166', hairColor: '#3b2733', skin: '#f6d2b8' },
  { shirt: '#4f86c6', accent: '#9ad1ff', hairColor: '#2b262b', skin: '#f0c7a5' },
  { shirt: '#9b72cf', accent: '#ff9ec4', hairColor: '#533445', skin: '#f7d8c4' },
  { shirt: '#4db6a3', accent: '#8ff5d2', hairColor: '#2b4f4a', skin: '#d4efe9' },
  { shirt: '#3d9ab5', accent: '#a9ecff', hairColor: '#23384a', skin: '#ecc19d' },
  { shirt: '#d99b3d', accent: '#ffe29a', hairColor: '#4b3527', skin: '#f4cfb3' },
  { shirt: '#e05d8f', accent: '#ffd1e3', hairColor: '#5a2542', skin: '#f5cbb6' },
  { shirt: '#64748b', accent: '#fbbf24', hairColor: '#1f2937', skin: '#e9c4a8' },
]

const SPECIES_LIST = [
  { key: 'human', label: '人类同事' },
  { key: 'robot', label: '机器人' },
  { key: 'cat', label: '猫咪' },
  { key: 'dog', label: '柴犬' },
  { key: 'penguin', label: '企鹅' },
  { key: 'fox', label: '小狐狸' },
] as const

const AVATAR_PRESET_POOL = [
  { hair: 0, hairColor: '#3a2b28', shirt: '#4f86c6', accent: '#ffd166', outfit: 0, skin: '#f9dcc2' },
  { hair: 15, hairColor: '#563b2e', shirt: '#e06d53', accent: '#ffd166', outfit: 6, skin: '#fde8d7' },
  { hair: 13, hairColor: '#a3322f', shirt: '#e05d8f', accent: '#ffd166', outfit: 4, skin: '#f9dcc2' },
  { hair: 1, hairColor: '#26222a', shirt: '#3b4458', accent: '#4db6a3', outfit: 3, skin: '#f4cda6' },
  { hair: 19, hairColor: '#c79252', shirt: '#f2a65a', accent: '#ff8fab', outfit: 7, skin: '#fde8d7' },
]

const THINKS = [
  { id: 'auto', label: '自动', desc: '跟模型默认' },
  { id: 'off', label: 'Off', desc: '最快最省' },
  { id: 'low', label: 'Low', desc: '轻量思考' },
  { id: 'medium', label: 'Medium', desc: '均衡推理' },
  { id: 'high', label: 'High', desc: '深度思考' },
  { id: 'xhigh', label: 'XHigh', desc: '全力推理' },
]

const SOUL_PRESETS = [
  { label: '严谨细致', speech: '简洁清晰，引用事实', persona: '做事严谨细致，先核实事实和上下文再行动；汇报分结论、依据、风险三段，不夸大结果。' },
  { label: '活泼创意', speech: '有画面感、爱打比方', persona: '思维活跃、富有创意，总能提出让人眼前一亮的角度；同时把点子落成具体可执行的内容。' },
  { label: '冷静极客', speech: '直给方案、代码说话', persona: '冷静理性的技术极客，偏爱最小改动和可验证方案，用脚本和测试证明结果。' },
]

function cloneInit(): Record<string, any> {
  const base: Record<string, any> = {
    id: '', name: '', role: '团队成员', specialty: '', persona: '', speechStyle: '', catchphrase: [],
    isManager: false, model: '', providerId: '', thinking: 'low', lockModel: false, temperature: null,
    contextTurns: 16, contextMaxTokens: 24000,
    contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
    permission: 'auto', capabilities: ['files_read'], customTools: [], wsId: '', department: '', maxRounds: 16,
    deskIndex: props.defaultDesk ?? null,
    avatar: normalizeOfficeAvatar({}),
    social: { chatty: 0.4, sociable: 0.55 },
  }
  const init = props.initial
  if (!init) return JSON.parse(JSON.stringify(base))
  const merged = { ...base, ...JSON.parse(JSON.stringify(init)) }
  merged.contextSources = { ...base.contextSources, ...(init.contextSources || {}) }
  merged.avatar = normalizeOfficeAvatar(init.avatar || undefined)
  merged.social = { ...base.social, ...(init.social || {}) }
  return merged
}

const form = reactive(cloneInit())
const step = ref(Math.min(3, Math.max(0, props.initialStep ?? 0)))
const faceMakerTab = ref<string>(props.initialLookTab === 'outfit' ? 'hair' : 'face')
const previewMode = ref<'front' | 'face' | 'desk'>(props.initialLookTab === 'outfit' ? 'front' : 'face')
const moodDemo = ref<'idle' | 'happy' | 'thinking'>('idle')
const hideGlassesPreview = ref(false)
const autoRotatePreview = ref(false)
const steps = ['捏脸与外观', '灵魂与性格', '大脑模型', '能力与权限']

const wearingGlasses = computed(() => (form.avatar.glasses || 0) > 0)
const speciesLabel = computed(() => SPECIES_LIST.find((x) => x.key === form.avatar.species)?.label || '人类同事')
const previewMood = computed<SpriteMood>(() => {
  if (previewMode.value === 'desk') return 'work'
  return moodDemo.value === 'thinking' ? 'idle' : moodDemo.value
})

function onFaceMakerTabChange(k: string) {
  const faceTabs = ['face', 'brows', 'eyes', 'nose', 'mouth', 'blush', 'glasses', 'beard']
  previewMode.value = faceTabs.includes(k) ? 'face' : 'front'
}

function randomFaceOnly() {
  Object.assign(form.avatar, randomFaceParams(), { species: 'human', robot: false })
  form.avatar = normalizeOfficeAvatar({ ...form.avatar })
}

function randomLook() {
  const pool = ['human', 'human', 'human', 'robot', 'cat', 'dog', 'penguin', 'fox']
  const sp = pool[Math.floor(Math.random() * pool.length)]!
  if (sp === 'human') {
    const preset = AVATAR_PRESET_POOL[Math.floor(Math.random() * AVATAR_PRESET_POOL.length)]!
    Object.assign(form.avatar, preset, randomHairParams(), { species: 'human', robot: false })
  } else {
    form.avatar.species = sp as any
    form.avatar.robot = sp === 'robot'
    const p = PALETTES[Math.floor(Math.random() * PALETTES.length)]!
    form.avatar.shirt = p.shirt
    form.avatar.accent = p.accent
  }
  form.avatar = normalizeOfficeAvatar({ ...form.avatar })
}

function resetFaceDefault() {
  form.avatar = normalizeOfficeAvatar({ ...form.avatar, ...defaultFaceParams() })
}

const saving = ref(false)
const errMsg = ref('')
const customToolsText = ref<string>(Array.isArray(form.customTools) ? form.customTools.join(', ') : '')
const writeScopesText = ref<string>(formatScopeText(form.writeScopes))
const wsLoading = ref(false)

const allModels = computed(() => props.meta.providers)

const estSegments = computed(() => {
  const rough = (s: string) => Math.max(0, Math.round(s.length * 0.68))
  const persona = form.contextSources.persona ? rough(`${form.name}${form.role}${form.specialty}${form.persona}`) + 80 : 0
  const brief = form.contextSources.bulletin ? 520 : 0
  const history = form.contextSources.history ? Math.round(form.contextTurns * 2 * 150 * 0.75) : 0
  const mem = form.contextSources.memories ? (form.memoryNotes?.length || 0) * 90 + 120 : 0
  return [
    { label: '人设', tokens: persona, color: '#8b7cf6' },
    { label: '简报/记忆', tokens: brief + mem, color: '#4db6a3' },
    { label: '本次任务', tokens: 450, color: '#5b8def' },
    { label: '近期对话', tokens: history, color: '#f4a261' },
  ]
})
const estTotal = computed(() => estSegments.value.reduce((s, x) => s + x.tokens, 0))

function pickDesk(d: number) {
  form.deskIndex = form.deskIndex === d ? null : d
}

function occupantAt(d: number): OfficeCharacter | null {
  return props.existing.find((c) => c.deskIndex === d && c.id !== form.id) || null
}

function applySoulPreset(p: (typeof SOUL_PRESETS)[number]) {
  form.persona = p.persona
  form.speechStyle = p.speech
}

async function bindLocalFolder() {
  if (wsLoading.value) return
  wsLoading.value = true
  try {
    const folder = await pickFolderNative()
    if (!folder) return
    const ws = await createWorkspace(folder)
    if (ws) {
      form.wsId = ws.id
      if (!props.meta.workspaces.some((w) => w.id === ws.id)) props.meta.workspaces.unshift({ id: ws.id, name: ws.name, path: ws.path })
      toast(`已绑定工作目录：${ws.name}`, { kind: 'success' })
    }
  } catch (e: any) {
    errMsg.value = e?.message || String(e)
  } finally {
    wsLoading.value = false
  }
}

function exportCurrentRecipe() {
  const recipe = buildCharacterRecipe({ ...form, avatar: { ...form.avatar } } as unknown as OfficeCharacter)
  const blob = new Blob([JSON.stringify(recipe, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = safeRecipeFilename(String(form.name || '角色'))
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
  toast('角色配方已导出为 .json，可在团队设置里一键导入回来', { kind: 'success' })
}

async function submit() {
  errMsg.value = ''
  if (!String(form.name).trim()) {
    errMsg.value = '请给成员起个名字（上方名字输入框）'
    step.value = 0
    return
  }
  saving.value = true
  try {
    const customTools = customToolsText.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
    const payload: Partial<OfficeCharacter> = {
      name: String(form.name).trim(),
      role: String(form.role || '团队成员').trim(),
      specialty: String(form.specialty || ''),
      persona: String(form.persona || ''),
      speechStyle: String(form.speechStyle || ''),
      catchphrase: typeof form.catchphrase === 'string'
        ? String(form.catchphrase).split(/[,，;；]/).map((s: string) => s.trim()).filter(Boolean).slice(0, 8)
        : (form.catchphrase || []),
      isManager: !!form.isManager,
      model: form.model || '', providerId: form.providerId || '', thinking: form.thinking || 'auto', lockModel: !!form.lockModel,
      contextTurns: Number(form.contextTurns) || 16, contextMaxTokens: Number(form.contextMaxTokens) || 24000,
      contextSources: { ...form.contextSources },
      permission: form.permission, capabilities: [...form.capabilities], customTools,
      wsId: form.wsId || '', department: String(form.department || '').trim(), writeScopes: parseScopeText(writeScopesText.value), maxRounds: Number(form.maxRounds) || 16,
      deskIndex: form.deskIndex === null || form.deskIndex === undefined || form.deskIndex === '' ? null : Number(form.deskIndex),
      avatar: normalizeOfficeAvatar({ ...form.avatar }),
      social: { ...form.social },
    }
    const char = props.mode === 'create' ? await createOfficeCharacter(payload) : await updateOfficeCharacter(form.id, payload)
    emit('saved', char, props.mode === 'create')
  } catch (e: any) {
    errMsg.value = e?.message || String(e)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
  <div class="ocm-mask" @mousedown.self="emit('close')">
    <div class="ocm-card" role="dialog" aria-modal="true">
      <header class="ocm-head">
        <div class="ocm-title">
          <span class="ocm-logo"><Icon :name="mode === 'create' ? 'sparkle' : 'brain'" :size="18" /></span>
          <div>
            <h3>{{ mode === 'create' ? '招募新同事 · 角色工坊（人森捏脸）' : `角色工坊 · 人森捏脸 · ${initial?.name}` }}</h3>
            <p>像人森一样捏五官、挑发型发色，实时预览正面特写与电脑前背影</p>
          </div>
        </div>
        <button class="ocm-x" @click="emit('close')"><Icon name="close" :size="16" /></button>
      </header>

      <div class="ocm-body">
        <!-- 左侧实时预览 -->
        <aside class="ocm-preview">
          <div class="ocm-stage-card">
            <div class="ocm-preview-tag">{{ speciesLabel }} · {{ previewMode === 'face' ? '3D 脸部特写' : previewMode === 'desk' ? '电脑前背影（含屏幕）' : '3D 全身造型' }}</div>
            <OfficeAvatarPreview :avatar="form.avatar" :mode="previewMode" :mood="previewMood" :hide-glasses="hideGlassesPreview" :auto-rotate="autoRotatePreview" />
            <div class="ocm-pv-switch">
              <button type="button" :class="{ on: previewMode === 'front' }" @click="previewMode = 'front'">正面全身</button>
              <button type="button" :class="{ on: previewMode === 'face' }" @click="previewMode = 'face'">脸部特写</button>
              <button type="button" :class="{ on: previewMode === 'desk' }" @click="previewMode = 'desk'">电脑前背影</button>
            </div>
            <div v-if="previewMode !== 'desk'" class="ocm-mood-row">
              <button type="button" :class="{ on: moodDemo === 'idle' }" @click="moodDemo = 'idle'">自然</button>
              <button type="button" :class="{ on: moodDemo === 'happy' }" @click="moodDemo = 'happy'">开心</button>
            </div>
            <div class="ocm-mood-row">
              <button v-if="wearingGlasses" type="button" :class="{ on: hideGlassesPreview }" @click="hideGlassesPreview = !hideGlassesPreview">{{ hideGlassesPreview ? '戴上眼镜' : '摘下眼镜' }}</button>
              <button type="button" :class="{ on: autoRotatePreview }" @click="autoRotatePreview = !autoRotatePreview">自动旋转</button>
            </div>
            <div class="ocm-pv-name">{{ form.name || '未命名成员' }}</div>
            <div class="ocm-pv-role">{{ form.role || '团队成员' }}</div>
          </div>

          <div class="ocm-quick-row">
            <button class="ocm-mini-btn" title="随机换一套完整造型" @click="randomLook"><Icon name="refresh" :size="12" /> 随机整套</button>
            <button class="ocm-mini-btn" title="只随机五官，保留发型衣服" @click="randomFaceOnly">随机五官</button>
          </div>
          <div class="ocm-quick-row" style="margin-top:6px">
            <button class="ocm-mini-btn" style="flex:1" title="还原标准五官比例" @click="resetFaceDefault">还原默认五官</button>
          </div>

          <div class="ocm-p-label">选择工位（点已占工位会互换）</div>
          <div class="ocm-desks">
            <button
              v-for="d in 8" :key="d - 1"
              class="ocm-desk" :class="{ on: form.deskIndex === d - 1, free: !occupantAt(d - 1) }"
              @click="pickDesk(d - 1)"
            >
              <OfficeAvatarBadge v-if="occupantAt(d - 1)" :avatar="occupantAt(d - 1)!.avatar" :size="22" />
              <span v-else class="ocm-plus">+</span>
              <small>{{ d }}号</small>
            </button>
          </div>
          <div v-if="form.deskIndex !== null && occupantAt(form.deskIndex)" class="ocm-swap-tip">
            保存后与原主互换工位
          </div>
        </aside>

        <!-- 右侧四步表单 -->
        <section class="ocm-main">
          <nav class="ocm-steps">
            <button
              v-for="(s, i) in steps" :key="s"
              :class="{ on: step === i, done: step > i }"
              @click="step = i"
            >
              <i>{{ i + 1 }}</i>{{ s }}
            </button>
          </nav>

          <!-- Step 1：人森 3D 捏脸与外观 -->
          <div v-if="step === 0" class="ocm-pane">
            <div class="ocm-id-strip">
              <label class="ocm-id-field"><span>名字 *</span><input v-model="form.name" maxlength="24" placeholder="给 TA 起个名字" /></label>
              <label class="ocm-id-field"><span>职务 / 头衔</span><input v-model="form.role" maxlength="40" placeholder="例如：视觉设计师" /></label>
              <label class="ocm-id-field"><span>部门</span><input v-model="form.department" list="ocm-dept-list" maxlength="20" placeholder="研发部" /><datalist id="ocm-dept-list"><option v-for="d in OFFICE_DEPT_PRESETS" :key="d" :value="d" /></datalist></label>
            </div>
            <OfficeFaceMaker v-model:avatar="form.avatar" :initial-tab="faceMakerTab" @tab-change="onFaceMakerTabChange" />
          </div>

          <!-- Step 2 -->
          <div v-else-if="step === 1" class="ocm-pane">
            <div class="ocm-field">
              <span>气质与做事风格模板</span>
              <div class="ocm-chip-grid three">
                <button v-for="p in SOUL_PRESETS" :key="p.label" @click="applySoulPreset(p)">{{ p.label }}</button>
              </div>
            </div>
            <label class="ocm-field">
              <span>专长标签（主管派活时会参考）</span>
              <input v-model="form.specialty" maxlength="160" placeholder="例如：竞品调研、结构化报告、前端页面动效" />
            </label>
            <label class="ocm-field">
              <span>人设与做事准则（注入角色上下文）</span>
              <textarea v-model="form.persona" rows="5" maxlength="4000" placeholder="写清 TA 是谁、做事原则、汇报习惯与底线…" />
            </label>
            <div class="ocm-two">
              <label class="ocm-field"><span>说话风格</span><input v-model="form.speechStyle" maxlength="80" placeholder="例如：温和简洁，爱用比喻" /></label>
              <label class="ocm-field"><span>口头禅（日常闲聊用，逗号分隔）</span><input :value="Array.isArray(form.catchphrase) ? form.catchphrase.join('，') : form.catchphrase" @input="form.catchphrase = ($event.target as HTMLInputElement).value" placeholder="我先看看，没问题，交给我" /></label>
            </div>
            <div class="ocm-field">
              <span>社交活跃度 <em class="ocm-val">{{ Math.round((form.social?.sociable ?? 0.5) * 100) }}%</em></span>
              <input v-model.number="form.social.sociable" type="range" min="0" max="1" step="0.05" class="ocm-range" />
              <small class="ocm-hint">影响空闲时邀请同事去茶水间聊天的频率；闲聊走本地规则与预设台词，不消耗 token。</small>
            </div>
            <label class="ocm-check-card">
              <input v-model="form.isManager" type="checkbox" />
              <div><b>设为团队主管</b><small>成为办公室默认负责人：未点名的消息默认交给 TA，「主管协同」由 TA 拆单与验收</small></div>
            </label>
          </div>

          <!-- Step 3 -->
          <div v-else-if="step === 2" class="ocm-pane">
            <div class="ocm-field">
              <span>指定模型</span>
              <select v-model="form.model" class="ocm-select">
                <option value="">跟随主模型（{{ meta.defaultModel || '当前默认' }}）</option>
                <optgroup v-for="p in allModels" :key="p.id" :label="p.name">
                  <option v-for="m in p.models" :key="p.id + m" :value="m">{{ m }}</option>
                </optgroup>
              </select>
              <label v-if="form.model" class="ocm-inline-check">
                <input v-model="form.lockModel" type="checkbox" /> 锁定此模型（调用失败时不自动 failover 换模型）
              </label>
            </div>
            <div class="ocm-field">
              <span>思考强度</span>
              <div class="ocm-thinks">
                <button v-for="t in THINKS" :key="t.id" :class="{ on: form.thinking === t.id }" @click="form.thinking = t.id">
                  <b>{{ t.label }}</b><small>{{ t.desc }}</small>
                </button>
              </div>
            </div>
            <div class="ocm-two">
              <div class="ocm-field">
                <span>保留最近对话轮数 <em class="ocm-val">{{ form.contextTurns }} 轮</em></span>
                <input v-model.number="form.contextTurns" type="range" min="1" max="60" step="1" class="ocm-range" />
              </div>
              <div class="ocm-field">
                <span>历史上下文 token 预算 <em class="ocm-val">{{ (form.contextMaxTokens / 1000).toFixed(0) }}k</em></span>
                <input v-model.number="form.contextMaxTokens" type="range" min="4000" max="64000" step="2000" class="ocm-range" />
              </div>
            </div>
            <div class="ocm-field">
              <span>上下文来源（勾选会拼进请求的素材）</span>
              <div class="ocm-chip-grid two">
                <button :class="{ on: form.contextSources.persona }" @click="form.contextSources.persona = !form.contextSources.persona">角色人设与职责</button>
                <button :class="{ on: form.contextSources.bulletin }" @click="form.contextSources.bulletin = !form.contextSources.bulletin">团队项目简报</button>
                <button :class="{ on: form.contextSources.history }" @click="form.contextSources.history = !form.contextSources.history">近期独立工作对话</button>
                <button :class="{ on: form.contextSources.memories }" @click="form.contextSources.memories = !form.contextSources.memories">相关长期记忆</button>
              </div>
            </div>
            <div class="ocm-ctx-bar-card">
              <div class="ocm-ctx-bar-head"><span>上下文构成预估</span><b>约 {{ (estTotal / 1000).toFixed(1) }}k tokens</b></div>
              <div class="ocm-ctx-bar">
                <i v-for="s in estSegments" :key="s.label" :style="{ width: Math.max(2, (s.tokens / estTotal) * 100) + '%', background: s.color }" />
              </div>
              <div class="ocm-ctx-legend">
                <span v-for="s in estSegments" :key="s.label"><i :style="{ background: s.color }"></i>{{ s.label }} {{ s.tokens }}</span>
              </div>
              <p class="ocm-hint">只发送给该角色的单次请求；主聊天全局模型与思考设置保持不变。上游产物交接会自动随子任务附带。</p>
            </div>
          </div>

          <!-- Step 4 -->
          <div v-else class="ocm-pane">
            <div class="ocm-field">
              <span>权限档位</span>
              <div class="ocm-seg-cards three">
                <button :class="{ on: form.permission === 'readonly' }" @click="form.permission = 'readonly'"><b>只读调研</b><small>只查读不改文件，适合分析/审阅</small></button>
                <button :class="{ on: form.permission === 'ask' }" @click="form.permission = 'ask'"><b>每次确认</b><small>写文件与命令弹卡等你批准</small></button>
                <button :class="{ on: form.permission === 'auto' }" @click="form.permission = 'auto'"><b>自主办公</b><small>常规写改自动做，危险命令仍确认</small></button>
              </div>
            </div>
            <div class="ocm-field">
              <span>能力包（决定下发哪些工具）</span>
              <div class="ocm-caps">
                <button v-for="cap in meta.capabilities" :key="cap.id" class="ocm-cap" :class="{ on: form.capabilities.includes(cap.id) }" @click="
                  form.capabilities.includes(cap.id)
                    ? form.capabilities.splice(form.capabilities.indexOf(cap.id), 1)
                    : form.capabilities.push(cap.id)
                ">
                  <Icon :name="cap.icon" :size="16" />
                  <div><b>{{ cap.label }}</b><small>{{ cap.desc }}</small></div>
                  <i class="ocm-check">{{ form.capabilities.includes(cap.id) ? '✓' : '' }}</i>
                </button>
              </div>
            </div>
            <div class="ocm-two">
              <div class="ocm-field">
                <span>默认工作目录</span>
                <div class="ocm-ws-row">
                  <select v-model="form.wsId" class="ocm-select">
                    <option value="">不绑定工作区（纯对话/文字交付）</option>
                    <option v-for="w in meta.workspaces" :key="w.id" :value="w.id">{{ w.name }}</option>
                  </select>
                  <button class="ocm-mini-btn" :disabled="wsLoading" title="选择本机文件夹绑定" @click="bindLocalFolder"><Icon name="folder-plus" :size="14" /></button>
                </div>
              </div>
              <div class="ocm-field">
                <span>单任务工具轮上限 <em class="ocm-val">{{ form.maxRounds }} 轮</em></span>
                <input v-model.number="form.maxRounds" type="range" min="4" max="40" step="1" class="ocm-range" />
              </div>
            </div>
            <div class="ocm-field">
              <span>默认写入范围（可选，逗号分隔）</span>
              <input v-model="writeScopesText" class="ocm-input" placeholder="例如 src/ui/**, docs/*.md（留空不限；越界写入会被拦截）" />
            </div>
            <details class="ocm-adv">
              <summary>高级：自定义工具名 / 通配符白名单</summary>
              <input v-model="customToolsText" class="ocm-input mt8" placeholder="例如 mcp__github__*, my_custom_tool" />
            </details>
          </div>

          <div v-if="errMsg" class="ocm-err">{{ errMsg }}</div>
        </section>
      </div>

      <footer class="ocm-foot">
        <button v-if="step > 0" class="ocm-btn ghost" @click="step--">上一步</button>
        <span v-else class="ocm-foot-tip">{{ mode === 'create' ? '创建后立即出现在办公室工位上' : '保存后从下一次任务起生效' }}</span>
        <div class="ocm-foot-r">
          <button class="ocm-btn ghost" @click="emit('close')">取消</button>
          <button v-if="mode === 'edit'" class="ocm-btn ghost" type="button" title="把当前设定导出为 .json 角色配方文件" @click="exportCurrentRecipe">导出配方</button>
          <button v-if="mode === 'edit' && step < 3" class="ocm-btn save-now" type="button" :disabled="saving" @click="submit">
            {{ saving ? '保存中…' : '立即保存修改' }}
          </button>
          <button v-if="step < 3" class="ocm-btn" :class="{ primary: mode === 'create' }" type="button" @click="step++">下一步 · {{ steps[step + 1] }}</button>
          <button v-else class="ocm-btn primary" :disabled="saving" @click="submit">
            {{ saving ? '保存中…' : mode === 'create' ? '创建并入驻工位' : '保存全部设定' }}
          </button>
        </div>
      </footer>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.ocm-mask {
  position: fixed; inset: 0; z-index: 3000;
  display: flex; align-items: center; justify-content: center;
  background: rgba(10, 13, 24, 0.64);
}
.ocm-card {
  width: min(1080px, 97vw);
  height: min(800px, 95vh);
  display: flex; flex-direction: column;
  border-radius: 20px;
  background: var(--bg);
  border: 1px solid var(--line);
  box-shadow: 0 28px 80px rgba(0, 0, 0, 0.42);
  overflow: hidden;
  color: var(--txt);
}
.ocm-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 18px 22px 14px; border-bottom: 1px solid var(--line);
}
.ocm-title { display: flex; align-items: center; gap: 12px; }
.ocm-logo {
  width: 36px; height: 36px; border-radius: 11px;
  display: inline-flex; align-items: center; justify-content: center;
  background: rgba(var(--accent-rgb), 0.14); color: var(--accent);
}
.ocm-title h3 { margin: 0; font-size: 16px; font-weight: 700; }
.ocm-title p { margin: 3px 0 0; font-size: 11.5px; color: var(--txt-dim); }
.ocm-x {
  width: 30px; height: 30px; border-radius: 8px; border: none;
  background: transparent; color: var(--txt-dim); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
}
.ocm-x:hover { background: var(--surface-2); color: var(--txt); }

.ocm-body { flex: 1 1 auto; min-height: 0; display: flex; }
.ocm-preview {
  width: 252px; flex: none; padding: 16px;
  border-right: 1px solid var(--line);
  background: var(--surface);
  overflow-y: auto;
}
.ocm-stage-card {
  border-radius: 16px;
  background: linear-gradient(180deg, rgba(var(--accent-rgb), 0.06), transparent);
  border: 1px solid var(--line);
  padding: 10px 10px 12px;
  text-align: center;
}
.ocm-preview-tag { font-size: 10.5px; color: var(--txt-dim); text-align: left; margin-bottom: 2px; }
.ocm-pv-switch { display: inline-flex; gap: 3px; padding: 3px; border-radius: 9px; background: var(--surface); border: 1px solid var(--line); margin: 4px 0 4px; }
.ocm-pv-switch button { border: 0; background: transparent; color: var(--txt-dim); font-size: 11px; padding: 5px 9px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.ocm-pv-switch button.on { background: var(--accent); color: #fff; font-weight: 600; }
.ocm-mood-row { display: inline-flex; gap: 4px; margin: 0 0 6px; }
.ocm-mood-row button { border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 10.5px; padding: 2px 9px; border-radius: 999px; cursor: pointer; }
.ocm-mood-row button.on { border-color: var(--accent); color: var(--accent); background: rgba(var(--accent-rgb), 0.08); }
.ocm-pv-name { font-size: 16px; font-weight: 700; margin-top: 2px; }
.ocm-pv-role { font-size: 11.5px; color: var(--txt-dim); margin-top: 2px; }
.ocm-face-box { display: flex; flex-direction: column; gap: 7px; padding: 10px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); }
.ocm-face-box > span { font-size: 11.5px; color: var(--txt); font-weight: 600; }
.ocm-eye-row { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--txt-dim); }
.ocm-eye-dot { width: 18px; height: 18px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
.ocm-eye-dot.on { border-color: var(--txt); box-shadow: 0 0 0 2px var(--bg); }
.ocm-eye-row input[type="color"] { width: 24px; height: 20px; padding: 0; border: 0; background: transparent; cursor: pointer; }
.ocm-quick-row { display: flex; gap: 6px; margin-top: 10px; }
.ocm-quick-row .ocm-mini-btn { flex: 1; justify-content: center; font-size: 11px; padding: 6px 4px; }
.ocm-p-label { font-size: 11px; color: var(--txt-dim); margin: 14px 0 8px; font-weight: 600; }
.ocm-palettes { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.ocm-pal { height: 26px; border-radius: 8px; border: 2px solid transparent; cursor: pointer; transition: transform 0.14s; }
.ocm-pal:hover { transform: scale(1.07); }
.ocm-pal.on { border-color: var(--txt); box-shadow: 0 0 0 2px var(--bg); }

.ocm-desks { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.ocm-desk {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  height: 44px; border-radius: 9px;
  border: 1px dashed var(--line); background: var(--surface-2);
  color: var(--txt-dim); cursor: pointer; padding: 2px;
}
.ocm-desk small { font-size: 9px; margin-top: 1px; }
.ocm-desk.free .ocm-plus { color: #4db6a3; font-weight: 700; font-size: 15px; line-height: 20px; }
.ocm-desk.on { border: 2px solid var(--accent); background: rgba(var(--accent-rgb), 0.14); color: var(--txt); }
.ocm-swap-tip { font-size: 10.5px; color: #e09f3e; margin-top: 7px; text-align: center; }

.ocm-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
.ocm-steps { display: flex; gap: 6px; padding: 14px 22px 0; }
.ocm-steps button {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 12px; border-radius: 9px;
  border: 1px solid transparent; background: transparent;
  color: var(--txt-dim); font-size: 12px; cursor: pointer;
}
.ocm-steps button i {
  font-style: normal; width: 17px; height: 17px; border-radius: 50%;
  background: var(--surface-2); font-size: 10px;
  display: inline-flex; align-items: center; justify-content: center;
}
.ocm-steps button.on { background: rgba(var(--accent-rgb), 0.1); border-color: rgba(var(--accent-rgb), 0.3); color: var(--txt); font-weight: 600; }
.ocm-steps button.on i { background: var(--accent); color: #fff; }

.ocm-pane { flex: 1; overflow-y: auto; padding: 16px 22px 18px; }

.ocm-id-strip { display: grid; grid-template-columns: 1.2fr 1.4fr 1fr; gap: 10px; margin-bottom: 14px; padding: 10px 12px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); }
.ocm-id-field { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ocm-id-field span { font-size: 11.5px; color: var(--txt-dim); font-weight: 600; white-space: nowrap; }
.ocm-id-field input { flex: 1; min-width: 0; width: 100%; padding: 6px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 12px; outline: none; }
.ocm-id-field input:focus { border-color: var(--accent); }
.ocm-preview .ocm-pv-switch { flex-wrap: wrap; justify-content: center; }

.ocm-look-tabs {
  display: inline-flex; align-self: flex-start; gap: 4px; padding: 4px; margin-bottom: 14px;
  border-radius: 12px; background: var(--surface); border: 1px solid var(--line);
}
.ocm-look-pane { display: flex; flex-direction: column; align-items: stretch; }
.ocm-look-tabs button {
  border: none; background: transparent; color: var(--txt-dim); font-size: 12.5px; font-weight: 500;
  padding: 7px 18px; border-radius: 9px; cursor: pointer;
}
.ocm-look-tabs button.on { background: var(--accent); color: #fff; font-weight: 600; }
.ocm-outfit-pane, .ocm-info-pane { display: flex; flex-direction: column; }
.ocm-hair-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
.ocm-hair-card {
  display: flex; flex-direction: column; align-items: center; gap: 3px;
  padding: 6px 3px; border-radius: 11px; border: 1.5px solid var(--line); background: var(--surface); color: var(--txt-dim); cursor: pointer;
}
.ocm-hair-card small { font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.ocm-hair-card.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); color: var(--txt); }
.ocm-swatch-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ocm-sw { position: relative; width: 26px; height: 26px; border-radius: 50%; border: 2px solid rgba(0,0,0,0.1); padding: 0; cursor: pointer; }
.ocm-sw.on { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent); }
.ocm-sw-custom { display: inline-flex; align-items: center; justify-content: center; background: conic-gradient(#ff8fab, #ffd166, #6bcb77, #9ad1ff, #c7b8ff, #ff8fab); color: #fff; font-weight: 700; }
.ocm-sw-custom input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
.ocm-btn.save-now { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.45); color: var(--accent); }
.ocm-btn.save-now:hover { background: rgba(var(--accent-rgb), 0.18); }
.ocm-field { display: block; margin-bottom: 15px; }
.ocm-field > span { display: block; font-size: 12px; font-weight: 600; color: var(--txt-dim); margin-bottom: 7px; }
.ocm-val { font-style: normal; color: var(--accent); margin-left: 4px; }
.ocm-two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.ocm-field input[type='text'], .ocm-field input:not([type]), .ocm-field textarea, .ocm-input, .ocm-select {
  width: 100%; box-sizing: border-box;
  padding: 9px 11px; border-radius: 10px;
  border: 1px solid var(--line); background: var(--surface);
  color: var(--txt); font-size: 12.5px; outline: none; font-family: inherit;
}
.ocm-field textarea { resize: vertical; line-height: 1.6; }
.ocm-field input:focus, .ocm-field textarea:focus, .ocm-select:focus { border-color: var(--accent); }

.ocm-chip-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 7px; }
.ocm-chip-grid.three { grid-template-columns: repeat(3, 1fr); }
.ocm-chip-grid.four { grid-template-columns: repeat(4, 1fr); }
.ocm-chip-grid.five { grid-template-columns: repeat(5, 1fr); }
.ocm-chip-grid.two { grid-template-columns: repeat(2, 1fr); }
.ocm-chip-grid button {
  padding: 8px 6px; border-radius: 9px;
  border: 1px solid var(--line); background: var(--surface);
  color: var(--txt-dim); font-size: 11.5px; cursor: pointer;
}
.ocm-chip-grid button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); color: var(--txt); font-weight: 600; }

.ocm-colors { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-top: 4px; }
.ocm-colors label {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  padding: 8px 10px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line);
  font-size: 11px; color: var(--txt-dim);
}
.ocm-colors input[type='color'] { width: 28px; height: 24px; border: none; background: none; padding: 0; cursor: pointer; }

.ocm-seg-cards { display: grid; gap: 9px; }
.ocm-seg-cards.two { grid-template-columns: 1fr 1fr; }
.ocm-seg-cards.three { grid-template-columns: repeat(3, 1fr); }
.ocm-seg-cards button {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px;
  padding: 11px 12px; border-radius: 12px; text-align: left;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer;
}
.ocm-seg-cards button b { font-size: 12.5px; }
.ocm-seg-cards button small { font-size: 10.5px; color: var(--txt-dim); line-height: 1.4; }
.ocm-seg-cards button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); }

.ocm-range { width: 100%; accent-color: var(--accent); }
.ocm-hint { font-size: 11px; color: var(--txt-dim); line-height: 1.55; margin: 6px 0 0; }
.ocm-check-card {
  display: flex; align-items: flex-start; gap: 10px;
  padding: 11px 12px; border-radius: 11px; border: 1px solid var(--line); background: var(--surface); cursor: pointer;
}
.ocm-check-card input { margin-top: 3px; accent-color: var(--accent); }
.ocm-check-card div { display: flex; flex-direction: column; gap: 3px; }
.ocm-check-card b { font-size: 12.5px; }
.ocm-check-card small { font-size: 11px; color: var(--txt-dim); }

.ocm-select { cursor: pointer; }
.ocm-inline-check { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--txt-dim); margin-top: 7px; }
.ocm-thinks { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; }
.ocm-thinks button {
  display: flex; flex-direction: column; gap: 3px; align-items: center;
  padding: 9px 4px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer;
}
.ocm-thinks button b { font-size: 11.5px; }
.ocm-thinks button small { font-size: 9.5px; color: var(--txt-dim); }
.ocm-thinks button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); }

.ocm-ctx-bar-card { padding: 12px 14px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); }
.ocm-ctx-bar-head { display: flex; justify-content: space-between; font-size: 11.5px; margin-bottom: 8px; }
.ocm-ctx-bar { display: flex; height: 8px; border-radius: 999px; overflow: hidden; gap: 2px; background: var(--surface-3); }
.ocm-ctx-bar i { display: block; border-radius: 2px; transition: width 0.2s; }
.ocm-ctx-legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 10.5px; color: var(--txt-dim); }
.ocm-ctx-legend span { display: inline-flex; align-items: center; gap: 4px; }
.ocm-ctx-legend i { width: 7px; height: 7px; border-radius: 2px; }

.ocm-caps { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ocm-cap {
  position: relative; display: flex; align-items: flex-start; gap: 9px; text-align: left;
  padding: 10px 11px; border-radius: 11px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer;
}
.ocm-cap > svg { color: var(--txt-dim); margin-top: 1px; flex: none; }
.ocm-cap div { display: flex; flex-direction: column; gap: 3px; min-width: 0; padding-right: 16px; }
.ocm-cap b { font-size: 12px; }
.ocm-cap small { font-size: 10px; color: var(--txt-dim); line-height: 1.35; }
.ocm-cap.on { border-color: rgba(var(--accent-rgb), 0.6); background: rgba(var(--accent-rgb), 0.08); }
.ocm-cap.on > svg { color: var(--accent); }
.ocm-check { position: absolute; top: 8px; right: 10px; font-style: normal; font-size: 12px; color: var(--accent); font-weight: 700; }
.ocm-ws-row { display: flex; gap: 6px; }
.ocm-mini-btn {
  display: inline-flex; align-items: center; gap: 5px;
  border: 1px solid var(--line); background: var(--surface-2); color: var(--txt);
  border-radius: 8px; padding: 6px 10px; font-size: 11.5px; cursor: pointer; flex: none;
}
.ocm-mini-btn:hover { border-color: var(--accent); }
.ocm-adv summary { font-size: 11.5px; color: var(--txt-dim); cursor: pointer; }
.mt8 { margin-top: 8px; }

.ocm-err { margin: 0 22px 10px; padding: 8px 11px; border-radius: 9px; background: rgba(231, 111, 81, 0.12); color: #e76f51; font-size: 12px; }
.ocm-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 13px 22px; border-top: 1px solid var(--line); background: var(--bg);
}
.ocm-foot-tip { font-size: 11px; color: var(--txt-dim); }
.ocm-foot-r { display: flex; gap: 8px; margin-left: auto; }
.ocm-btn {
  padding: 8px 16px; border-radius: 10px; font-size: 12.5px; font-weight: 600; cursor: pointer;
  border: 1px solid var(--line);
}
.ocm-btn.ghost { background: transparent; color: var(--txt-dim); }
.ocm-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.ocm-btn:disabled { opacity: 0.6; cursor: not-allowed; }

@media (max-width: 860px) {
  .ocm-preview { display: none; }
  .ocm-chip-grid { grid-template-columns: repeat(3, 1fr); }
  .ocm-two { grid-template-columns: 1fr; }
}

.ocm-species-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 7px; }
.ocm-species-grid button { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 9px 10px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer; text-align: left; }
.ocm-species-grid button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); }
.ocm-species-grid b { font-size: 12.5px; }
.ocm-species-grid small { font-size: 10.5px; color: var(--txt-dim); line-height: 1.3; }
</style>
