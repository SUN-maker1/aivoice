<script setup lang="ts">
import { computed, nextTick, onUnmounted, reactive, ref, watch } from 'vue'
import { state, ui, toast } from '../lib/state'
import {
  closeModelSheet,
  openSettings,
  loadProviders,
  providerHost,
  selectModel,
  refreshProvider,
  saveProvider,
  deleteProvider,
  updateProviderModels,
  saveModelMeta,
  getWorkbuddyStatus,
  enableWorkbuddyProvider,
  getOpencodeStatus,
  enableOpencodeProvider,
  getZcodeStatus,
  enableZcodeProvider,
  getQuworkStatus,
  enableQuworkProvider,
} from '../lib/api'
import { CAP_INFO, CAP_KEYS, CAP_LEGEND, THINK_LEVELS, fmtCtx, modelMeta } from '../lib/models'
import { t } from '../lib/i18n'
import UiSheet from './ui/UiSheet.vue'
import UiChip from './ui/UiChip.vue'
import UiIconButton from './ui/UiIconButton.vue'
import UiField from './ui/UiField.vue'
import UiInput from './ui/UiInput.vue'
import UiListRow from './ui/UiListRow.vue'

const filterInput = ref('')
const filter = ref('')
let filterTimer: ReturnType<typeof setTimeout> | undefined
watch(filterInput, (v) => {
  if (filterTimer) clearTimeout(filterTimer)
  filterTimer = setTimeout(() => { filter.value = v }, 80)
})
onUnmounted(() => { if (filterTimer) clearTimeout(filterTimer) })
const showForm = ref(false)
const addBoxFor = ref<string | null>(null)
const addModelName = ref('')
const refreshing = ref<string | null>(null)
const saving = ref(false)
const wbStatus = ref<any>(null)
const wbEnabling = ref(false)
const wbHasProvider = computed(() => state.providers.some((p: any) => p.workbuddy === 'ai' || p.id === 'workbuddy-ai'))
const ocStatus = ref<any>(null)
const ocEnabling = ref(false)
const ocHasProvider = computed(() => state.providers.some((p: any) => p.opencode === 'ai' || p.id === 'opencode-free'))
const zcStatus = ref<any>(null)
const zcEnabling = ref(false)
const zcHasProvider = computed(() => state.providers.some((p: any) => p.zcode === 'plan' || p.id === 'zcode-plan' || String(p.base_url || '').includes('/zcode-relay/v1')))
const qwStatus = ref<any>(null)
const qwEnabling = ref(false)
const qwHasProvider = computed(() => state.providers.some((p: any) => p.quwork === 'local' || p.id === 'quwork'))
const keyVisible = ref(false)
// 正在展开“能力与参数”的模型（providerId|model）
const metaFor = ref<string | null>(null)
const ctxDraft = ref('')

const form = reactive({
  name: '',
  base_url: '',
  protocol: 'openai' as 'openai' | 'anthropic',
  api_key: '',
  initialModel: '',
})

// 带网址的占位符要从脚本传：模板里组件属性值含 // 时，vue-tsc 生成的类型检查代码会被当成注释而报错
const BASE_URL_PH = 'https://api.example.com/v1'
const ANTH_URL_PH = 'https://api.anthropic.com'

const presets = computed(() => [
  { name: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', protocol: 'openai' as const },
  { name: 'Anthropic', url: 'https://api.anthropic.com', model: '', protocol: 'anthropic' as const },
  { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', protocol: 'openai' as const },
  { name: t('阶跃星辰'), url: 'https://api.stepfun.com/v1', model: 'step-5-preview', protocol: 'openai' as const },
  { name: t('阿里云百炼'), url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', protocol: 'openai' as const },
])

const totalModels = computed(() => state.providers.reduce((n, p) => n + (p.models || []).length, 0))
const activePid = computed(() => (state.cfg.active && state.cfg.active.provider) || '')
const currentModel = computed(() => state.cfg.model || '')

const MODEL_PAGE_SIZE = 80
const showAllGroups = reactive(new Set<string>())

const visible = computed(() => {
  const f = filter.value.trim().toLowerCase()
  return state.providers
    .map((prov) => {
      const all = prov.models || []
      const nameHit = (prov.name || '').toLowerCase().includes(f)
      const matched = !f || nameHit ? all : all.filter((m) => m.toLowerCase().includes(f))
      const shown = showAllGroups.has(prov.id) ? matched : matched.slice(0, MODEL_PAGE_SIZE)
      const models = shown.map((m) => ({
        m,
        meta: modelMeta(prov.id, m),
      }))
      return { prov, models, totalMatched: matched.length, nameHit }
    })
    .filter((x) => !filter.value || x.totalMatched || x.nameHit)
})

function hiddenModelsCount(provId: string, totalMatched: number): number {
  return Math.max(0, totalMatched - (showAllGroups.has(provId) ? totalMatched : MODEL_PAGE_SIZE))
}

function expandAllGroupModels(provId: string) {
  showAllGroups.add(provId)
}

watch(
  () => ui.modelSheet,
  (open) => {
    if (open) {
      filterInput.value = ''
      filter.value = ''
      loadProviders()
      void loadWbStatus()
      void loadOcStatus()
      void loadZcStatus()
      void loadQwStatus()
      // 从模型浮层「添加运营商」入口进来时直达表单，省去再点一次
      if (ui.modelSheetAddForm) startAdd()
      else showForm.value = false
      resetModelScroll()
    }
  },
)

function isOpen(id: string) {
  return !!filter.value || state.openGroups.has(id)
}

function toggleGroup(id: string) {
  if (state.openGroups.has(id)) state.openGroups.delete(id)
  else state.openGroups.add(id)
}

function resetModelScroll() {
  nextTick(() => {
    const body = document.getElementById('modelSheet')?.querySelector('.model-sheet-body')
    if (body) body.scrollTop = 0
  })
}

function startAdd() {
  state.editingProvider = null
  form.name = ''
  form.base_url = ''
  form.protocol = 'openai'
  form.api_key = ''
  form.initialModel = ''
  keyVisible.value = false
  showForm.value = true
  resetModelScroll()
}

function startEdit(prov: any) {
  state.editingProvider = prov.id
  form.name = prov.name || ''
  form.base_url = prov.base_url || ''
  form.protocol = prov.protocol === 'anthropic' ? 'anthropic' : 'openai'
  form.api_key = ''
  form.initialModel = ''
  keyVisible.value = false
  showForm.value = true
  resetModelScroll()
}

async function loadWbStatus() {
  try {
    wbStatus.value = await getWorkbuddyStatus()
  } catch {
    wbStatus.value = null
  }
}

async function doEnableWorkbuddy() {
  if (wbEnabling.value) return
  wbEnabling.value = true
  try {
    const j = await enableWorkbuddyProvider(false)
    const fm = j.freeModels?.length ? j.freeModels : j.models || []
    toast(t('已接入 WorkBuddy AI：') + fm.slice(0, 3).join('、') + t(' 等模型，返回列表点选即可使用'), 4200)
    await loadWbStatus()
  } catch (e: any) {
    toast(t('接入失败：') + (e?.message || String(e)), 5000)
  } finally {
    wbEnabling.value = false
  }
}

async function loadOcStatus() {
  try {
    ocStatus.value = await getOpencodeStatus()
  } catch {
    ocStatus.value = null
  }
}

async function doEnableOpencode() {
  if (ocEnabling.value) return
  ocEnabling.value = true
  try {
    const j = await enableOpencodeProvider(false)
    const fm = j.freeModels?.length ? j.freeModels : j.models || []
    toast(t('已接入 OpenCode：') + fm.slice(0, 3).join('、') + t(' 等模型，返回列表点选即可使用'), 4200)
    await loadOcStatus()
  } catch (e: any) {
    toast(t('接入失败：') + (e?.message || String(e)), 5000)
  } finally {
    ocEnabling.value = false
  }
}

async function loadZcStatus() {
  try {
    zcStatus.value = await getZcodeStatus()
  } catch {
    zcStatus.value = null
  }
}

async function doEnableZcode() {
  if (zcEnabling.value) return
  zcEnabling.value = true
  try {
    const r = await enableZcodeProvider(false)
    const fm = r.freeModels?.length ? r.freeModels : r.models || []
    toast(t('已接入 ZCode 套餐额度：') + fm.slice(0, 4).join('、') + t('，返回列表点选即可使用'), 4600)
    await loadZcStatus()
  } catch (e: any) {
    toast(t('接入失败：') + (e?.message || String(e)), 5000)
  } finally {
    zcEnabling.value = false
  }
}

async function loadQwStatus() {
  try {
    qwStatus.value = await getQuworkStatus()
  } catch {
    qwStatus.value = null
  }
}

async function doEnableQuwork() {
  if (qwEnabling.value) return
  qwEnabling.value = true
  try {
    const r = await enableQuworkProvider(false)
    const fm = r.models || []
    toast(t('已接入 QuWork 模型：') + fm.slice(0, 3).join('、') + t('，返回列表点选即可使用'), 4600)
    await loadQwStatus()
  } catch (e: any) {
    toast(t('接入失败：') + (e?.message || String(e)), 5000)
  } finally {
    qwEnabling.value = false
  }
}

function applyPreset(p: (typeof presets.value)[number]) {
  form.name = p.name
  form.base_url = p.url
  form.protocol = p.protocol
  form.initialModel = p.model
}

async function doRefresh(prov: any, btn?: HTMLElement) {
  refreshing.value = prov.id
  await refreshProvider(prov.id, false)
  refreshing.value = null
  if (btn) btn.textContent = t('获取列表')
}

async function doDelete(prov: any) {
  if (!window.confirm(t('删除运营商「{name}」及其模型配置？', { name: prov.name }))) return
  const ok = await deleteProvider(prov.id)
  if (ok) toast(t('运营商已删除'))
}

function openAddBox(id: string) {
  addBoxFor.value = addBoxFor.value === id ? null : id
  addModelName.value = ''
}

async function submitAddModel(prov: any) {
  const name = addModelName.value.trim()
  if (!name) {
    toast(t('请输入模型 ID'))
    return
  }
  if ((prov.models || []).includes(name)) {
    toast(t('这个模型已经在列表里'))
    return
  }
  try {
    await updateProviderModels(prov.id, [...(prov.models || []), name])
    toast(t('已添加 ') + name)
    addModelName.value = ''
    addBoxFor.value = null
  } catch (e: any) {
    toast(e.message || t('添加失败'))
  }
}

async function removeModel(prov: any, m: string) {
  if (prov.id === activePid.value && m === currentModel.value) {
    toast(t('当前模型正在使用，请先切换到其他模型'))
    return
  }
  if (!window.confirm(t('从「{name}」中移除模型 {model}？', { name: prov.name, model: m }))) return
  try {
    await updateProviderModels(
      prov.id,
      (prov.models || []).filter((x: string) => x !== m),
    )
    toast(t('已移除 ') + m)
  } catch (e: any) {
    toast(e.message || t('移除失败'))
  }
}

/* ---------------- 模型能力 / 上下文 / 思考强度 ---------------- */
function metaKey(prov: any, m: string) {
  return prov.id + '|' + m
}

function metaOf(prov: any, m: string) {
  return modelMeta(prov.id, m)
}

function toggleMeta(prov: any, m: string) {
  const k = metaKey(prov, m)
  if (metaFor.value === k) {
    metaFor.value = null
    return
  }
  metaFor.value = k
  ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000))
}

async function patchMeta(prov: any, m: string, patch: Record<string, any>) {
  try {
    await saveModelMeta(prov.id, m, patch)
  } catch (e: any) {
    toast(e.message || t('保存失败'))
  }
}

async function toggleCap(prov: any, m: string, cap: string) {
  const caps = [...metaOf(prov, m).caps]
  const i = caps.indexOf(cap)
  if (i >= 0) caps.splice(i, 1)
  else caps.push(cap)
  await patchMeta(prov, m, { caps })
}

async function commitCtx(prov: any, m: string) {
  const k = Math.round(Number(ctxDraft.value))
  if (!k || k <= 0) {
    ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000))
    return
  }
  await patchMeta(prov, m, { ctx: k * 1000 })
}

function onCtxEnter(e: KeyboardEvent, prov: any, m: string) {
  if (e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  void commitCtx(prov, m)
}

function onAddModelEnter(e: KeyboardEvent, prov: any) {
  if (e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  void submitAddModel(prov)
}

async function setThinking(prov: any, m: string, level: string) {
  await patchMeta(prov, m, { thinking: level })
}

async function resetMeta(prov: any, m: string) {
  await patchMeta(prov, m, { caps: null, ctx: null, thinking: 'auto' })
  ctxDraft.value = String(Math.round(metaOf(prov, m).ctx / 1000))
  toast(t('已恢复自动识别'))
}

async function pick(prov: any, m: string) {
  await selectModel(prov.id, m)
}

async function submitForm() {
  const name = form.name.trim()
  const baseUrl = form.base_url.trim()
  const key = form.api_key.trim()
  const editingId = state.editingProvider
  if (!name) {
    toast(t('请填写运营商名称'))
    return
  }
  if (!baseUrl) {
    toast(t('请填写 API 地址'))
    return
  }
  if (!editingId && !key) {
    toast(t('请填写 API Key'))
    return
  }

  const current = editingId ? state.providers.find((p) => p.id === editingId) : null
  const models = [...((current && current.models) || [])]
  if (form.initialModel && !models.includes(form.initialModel)) models.push(form.initialModel)

  saving.value = true
  try {
    const j = await saveProvider({
      id: editingId || undefined,
      name,
      base_url: baseUrl,
      protocol: form.protocol,
      api_key: key && key.indexOf('•') < 0 ? key : '',
      models,
    })
    const pid = j.provider && j.provider.id
    if (pid) state.openGroups.add(pid)
    showForm.value = false
    await loadProviders()
    if (!editingId && pid) {
      const result = await refreshProvider(pid, true)
      if (result && result.ok && (result.models || []).length) toast(t('已保存，并获取 {n} 个模型', { n: String(result.models.length) }))
      else toast(t('运营商已保存，可手动添加模型'))
    } else {
      toast(t('运营商设置已保存'))
    }
  } catch (e: any) {
    toast(t('保存失败：') + e.message, 3200)
  } finally {
    saving.value = false
  }
}

function backToList() {
  showForm.value = false
  state.editingProvider = null
  resetModelScroll()
}

</script>

<template>
  <UiSheet id="modelSheet" :open="ui.modelSheet" :title="t('选择模型')" body-class="model-sheet-body" @close="closeModelSheet">
    <template #head-right>
      <UiIconButton :label="t('设置')" @click="closeModelSheet(); openSettings(false)">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.4-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4z" /></svg>
      </UiIconButton>
    </template>

      <section v-show="!showForm" id="modelBrowser">
        <div class="model-search">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
          <input v-model="filterInput" type="text" :placeholder="t('搜索运营商或模型')" autocapitalize="off" autocorrect="off" spellcheck="false" />
          <button v-show="!!filterInput" type="button" :aria-label="t('清空搜索')" @click="filterInput = ''; filter = ''">×</button>
        </div>
        <div class="model-list-caption">
          <span>{{ t('运营商与模型') }}</span>
          <span>{{ state.providers.length ? t('{p} 个运营商 · {m} 个模型', { p: String(state.providers.length), m: String(totalModels) }) : '' }}</span>
        </div>

        <div class="cap-legend">
          <span v-for="c in CAP_LEGEND" :key="c" class="lg-item">
            <i class="lg-dot" :class="'cap-' + c"></i>
            <b>{{ CAP_INFO[c].short }}</b>
            <em>{{ CAP_INFO[c].hint }}</em>
          </span>
          <span class="lg-item lg-none">
            <i class="lg-dot"></i>
            <b>{{ t('无标记') }}</b>
            <em>{{ t('纯文本对话，不能看图也不能画图') }}</em>
          </span>
        </div>

        <div v-if="!state.providers.length" class="model-empty">{{ t('还没有运营商') }}<br />{{ t('点击下方「添加运营商」开始接入') }}</div>
        <div v-else-if="!visible.length" class="model-empty">{{ t('没有找到匹配的运营商或模型') }}</div>

        <div
          v-for="{ prov, models, totalMatched } in visible"
          :key="prov.id"
          class="prov-group"
          :class="{ open: isOpen(prov.id), 'active-provider': prov.id === activePid }"
        >
          <div class="prov-head">
            <button type="button" class="prov-toggle" :aria-expanded="isOpen(prov.id)" @click="toggleGroup(prov.id)">
              <svg class="chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              <span class="prov-logo">{{ (prov.name || 'AI').trim().charAt(0) || 'AI' }}</span>
              <span class="prov-name-wrap">
                <span class="prov-name">{{ prov.name || prov.base_url || prov.id }}</span>
                <span class="prov-host">{{ providerHost(prov.base_url) }}</span>
              </span>
              <span v-if="prov.id === activePid" class="prov-badge">{{ t('当前') }}</span>
              <span class="prov-count">{{ (prov.models || []).length }}</span>
            </button>
          </div>

          <div v-if="isOpen(prov.id)" class="prov-body">
            <div class="prov-actions">
              <button type="button" class="prov-act" @click="openAddBox(prov.id)">{{ t('＋ 添加模型') }}</button>
              <button type="button" class="prov-act" :disabled="refreshing === prov.id" @click="doRefresh(prov)">
                {{ refreshing === prov.id ? t('获取中…') : t('获取列表') }}
              </button>
              <button type="button" class="prov-act" @click="startEdit(prov)">{{ t('编辑') }}</button>
              <button v-if="state.providers.length > 1" type="button" class="prov-act danger" @click="doDelete(prov)">{{ t('删除') }}</button>
            </div>

            <div class="prov-models">
              <template v-for="{ m, meta } in models" :key="m">
                <UiListRow
                  class="model-row"
                  :class="{ expanded: metaFor === metaKey(prov, m) }"
                  :active="prov.id === activePid && m === currentModel"
                  tone="accent"
                  :press="false"
                >
                  <button type="button" class="model-select" :title="m" @click="pick(prov, m)">
                    <span class="n">{{ m }}</span>
                    <span
                      v-for="c in meta.caps.slice(0, 2)"
                      :key="c"
                      class="tag"
                      :class="['cap-' + c, { needs: c === 'image' || c === 'video' }]"
                      :title="CAP_INFO[c]?.hint"
                    >{{ CAP_INFO[c]?.short || c }}</span>
                    <span v-if="meta.caps.length > 2" class="tag more" :title="meta.caps.map((c) => CAP_INFO[c]?.short).join('、')">+{{ meta.caps.length - 2 }}</span>
                    <span class="ctx-mini">{{ fmtCtx(meta.ctx) }}</span>
                    <svg v-if="prov.id === activePid && m === currentModel" class="check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l5 5L20 6" /></svg>
                  </button>
                  <template #actions>
                    <button type="button" class="model-more" :class="{ on: metaFor === metaKey(prov, m) }" :aria-label="t('设置 ') + m" @click.stop="toggleMeta(prov, m)">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2.2" /><circle cx="10" cy="17" r="2.2" /></svg>
                    </button>
                    <button type="button" class="model-del" :aria-label="t('移除 ') + m" @click="removeModel(prov, m)">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                    </button>
                  </template>
                </UiListRow>

                <div v-if="metaFor === metaKey(prov, m)" class="meta-panel">
                  <div class="meta-line">
                    <span class="meta-label">{{ t('能力') }}</span>
                    <div class="cap-chips">
                      <UiChip
                        v-for="c in CAP_KEYS"
                        :key="c"
                        size="sm"
                        soft
                        :active="metaOf(prov, m).caps.includes(c)"
                        @click="toggleCap(prov, m, c)"
                      >{{ CAP_INFO[c].label }}</UiChip>
                    </div>
                  </div>
                  <div class="meta-note">
                    <span v-if="metaOf(prov, m).custom" class="meta-flag">{{ t('当前为手动设置') }}</span>
                    <b>{{ t('看图') }}</b>{{ t('＝可以把图片发给他识别；') }}<b>{{ t('生图 / 视频') }}</b>{{ t('＝这类模型能出图出片，但要上游提供专用接口，聊天接口做不到；') }}<b>{{ t('都不勾') }}</b>{{ t('＝纯文本对话模型。') }}
                  </div>
                  <div class="meta-line">
                    <span class="meta-label">{{ t('上下文') }}</span>
                    <div class="ctx-input">
                      <input v-model="ctxDraft" type="number" inputmode="numeric" min="1" @blur="commitCtx(prov, m)" @keydown.enter="onCtxEnter($event, prov, m)" />
                      <span>k tokens</span>
                    </div>
                  </div>
                  <div class="meta-line">
                    <span class="meta-label">{{ t('思考强度') }}</span>
                    <div class="cap-chips">
                      <UiChip
                        v-for="lv in THINK_LEVELS"
                        :key="lv"
                        size="sm"
                        soft
                        :active="metaOf(prov, m).thinking === lv"
                        :tooltip="t(`think.hint.${lv}`)"
                        @click="setThinking(prov, m, lv)"
                      >{{ t(`think.${lv}`) }}</UiChip>
                    </div>
                  </div>
                  <div class="meta-foot">
                    <button type="button" class="meta-reset" @click="resetMeta(prov, m)">{{ t('恢复自动识别') }}</button>
                    <span class="meta-hint">{{ t('标签只影响界面提示；上下文与思考强度会用于真实请求') }}</span>
                  </div>
                </div>
              </template>
              <div v-if="!totalMatched" class="model-empty">
                {{ filter ? t('没有匹配的模型') : t('还没有模型，点上方「添加模型」或「获取列表」') }}
              </div>
              <button
                v-if="hiddenModelsCount(prov.id, totalMatched) > 0"
                type="button"
                class="model-more-btn"
                @click="expandAllGroupModels(prov.id)"
              >{{ t('显示其余 {n} 个模型', { n: String(hiddenModelsCount(prov.id, totalMatched)) }) }}</button>
            </div>

            <div v-if="addBoxFor === prov.id" class="add-model-box">
              <input v-model="addModelName" type="text" :placeholder="t('输入完整模型 ID')" autocapitalize="off" autocorrect="off" spellcheck="false" @keydown.enter="onAddModelEnter($event, prov)" />
              <button type="button" @click="submitAddModel(prov)">{{ t('添加') }}</button>
            </div>
          </div>
        </div>

        <button type="button" class="add-provider-entry" @click="startAdd">
          <span class="entry-plus">＋</span>
          <span class="entry-text"><b>{{ t('添加运营商') }}</b></span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </button>
      </section>

      <section v-show="showForm" id="providerForm" class="provider-editor">
        <button type="button" class="provider-back" @click="backToList">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          {{ t('返回模型列表') }}
        </button>
        <div class="provider-form-intro">
          <h3>{{ state.editingProvider ? t('编辑运营商') : t('添加运营商') }}</h3>
        </div>
        <div class="wb-free-card">
          <div class="wb-free-head">
            <b>{{ t('WorkBuddy AI 免费额度模型') }}</b>
            <span class="wb-free-tag">{{ t('本机登录免 Key') }}</span>
          </div>
          <p class="wb-free-desc">{{ t('复用本机已登录的 WorkBuddy AI 账号免费额度（Hy4.1 flash 等 x0.00 模型），支持工具调用、思考与看图，经本地服务自动中转。') }}</p>
          <div v-if="wbStatus?.freeModels?.length" class="wb-free-models">{{ wbStatus.freeModels.join(' · ') }}</div>
          <div v-if="wbStatus && !wbStatus.installed" class="wb-free-warn">{{ t('未检测到本机 WorkBuddy AI 登录信息，请先打开并登录 WorkBuddy AI。') }}</div>
          <div class="wb-free-actions">
            <button type="button" class="wb-free-btn" :disabled="wbEnabling || (wbStatus && !wbStatus.installed)" @click="doEnableWorkbuddy">
              {{ wbEnabling ? t('正在接入…') : wbHasProvider ? t('更新 WorkBuddy 模型') : t('一键接入免费模型') }}
            </button>
            <span v-if="wbHasProvider" class="wb-free-added">{{ t('已添加，可在列表中直接选用') }}</span>
          </div>
        </div>

        <div class="wb-free-card">
          <div class="wb-free-head">
            <b>{{ t('OpenCode 免费模型') }}</b>
            <span class="wb-free-tag">{{ t('本机登录免 Key') }}</span>
          </div>
          <p class="wb-free-desc">{{ t('复用本机 OpenCode 免费模型（DeepSeek V4.1 Flash Free、Hy4 flash Free 等零成本模型），支持工具调用、思考与看图。需保持 OpenCode 桌面版在本机运行，经本地中转自动转换。') }}</p>
          <div v-if="ocStatus?.freeModels?.length" class="wb-free-models">{{ ocStatus.freeModels.join(' · ') }}</div>
          <div v-if="ocStatus && !ocStatus.running" class="wb-free-warn">{{ t('未检测到运行中的 OpenCode 本地服务，请先打开 OpenCode 桌面版后重试。') }}</div>
          <div class="wb-free-actions">
            <button type="button" class="wb-free-btn" :disabled="ocEnabling || (ocStatus && !ocStatus.running)" @click="doEnableOpencode">
              {{ ocEnabling ? t('正在接入…') : ocHasProvider ? t('更新 OpenCode 模型') : t('一键接入免费模型') }}
            </button>
            <span v-if="ocHasProvider" class="wb-free-added">{{ t('已添加，可在列表中直接选用') }}</span>
          </div>
        </div>

        <div class="wb-free-card">
          <div class="wb-free-head">
            <b>{{ t('ZCode 套餐额度模型（GLM-5.4）') }}</b>
            <span class="wb-free-tag">{{ t('本机登录免 Key') }}</span>
          </div>
          <p class="wb-free-desc">{{ t('复用本机已登录的 ZCode 客户端套餐额度（如 GLM-5.4 等），支持工具调用与思考，经本地服务自动中转，自动识别当前套餐有额度的模型。') }}</p>
          <div v-if="zcStatus?.freeModels?.length" class="wb-free-models">{{ zcStatus.freeModels.join(' · ') }}</div>
          <div v-if="zcStatus && !zcStatus.loggedIn" class="wb-free-warn">{{ zcStatus.error || t('未检测到已登录的 ZCode 账号，请先打开 ZCode 客户端登录并领取套餐。') }}</div>
          <div class="wb-free-actions">
            <button type="button" class="wb-free-btn" :disabled="zcEnabling || (zcStatus && !zcStatus.loggedIn)" @click="doEnableZcode">
              {{ zcEnabling ? t('正在探测套餐并接入…') : zcHasProvider ? t('更新 ZCode 模型') : t('一键接入免费模型') }}
            </button>
            <span v-if="zcHasProvider" class="wb-free-added">{{ t('已添加，可在列表中直接选用') }}</span>
          </div>
        </div>

        <div class="wb-free-card">
          <div class="wb-free-head">
            <b>{{ t('QuWork 模型（DeepSeek/GLM/Kimi/Qwen/豆包）') }}</b>
            <span class="wb-free-tag">{{ t('本机登录免 Key') }}</span>
          </div>
          <p class="wb-free-desc">{{ t('复用本机已登录的 QuWork 客户端账号，直连官方模型网关，无需中转。自动检测每个模型的上下文档位、看图能力与思考档位（off/low/high/max）。') }}</p>
          <div v-if="qwStatus?.models?.length" class="wb-free-models">{{ qwStatus.models.slice(0, 6).join(' · ') }}{{ qwStatus.models.length > 6 ? t(' 等 {n} 个模型', { n: String(qwStatus.models.length) }) : '' }}</div>
          <div v-if="qwStatus && !qwStatus.installed" class="wb-free-warn">{{ t('未检测到本机 QuWork 客户端，请先安装并登录 QuWork。') }}</div>
          <div v-else-if="qwStatus && !qwStatus.loggedIn" class="wb-free-warn">{{ qwStatus.error || t('未检测到 QuWork 登录凭据，请打开 QuWork 客户端登录后重试。') }}</div>
          <div v-else-if="qwStatus?.error" class="wb-free-warn">{{ qwStatus.error }}</div>
          <div class="wb-free-actions">
            <button type="button" class="wb-free-btn" :disabled="qwEnabling || (qwStatus && (!qwStatus.installed || !qwStatus.loggedIn))" @click="doEnableQuwork">
              {{ qwEnabling ? t('正在探测并接入…') : qwHasProvider ? t('更新 QuWork 模型') : t('一键接入 QuWork 模型') }}
            </button>
            <span v-if="qwHasProvider" class="wb-free-added">{{ t('已添加，可在列表中直接选用') }}</span>
          </div>
        </div>

        <div class="provider-presets">
          <span>{{ t('快速填入常用服务') }}</span>
          <div class="preset-chips">
            <button v-for="p in presets" :key="p.name" type="button" :class="{ active: form.name === p.name && form.base_url === p.url }" @click="applyPreset(p)">{{ p.name }}</button>
          </div>
        </div>

        <div class="form-step">
          <div class="form-step-title"><b>{{ t('运营商名称') }}</b></div>
          <UiField>
            <UiInput v-model="form.name" :placeholder="t('例如：DeepSeek、阶跃星辰')" autocomplete="off" spellcheck="false" />
          </UiField>
        </div>

        <div class="form-step">
          <div class="form-step-title"><b>{{ t('连接信息') }}</b></div>
          <UiField :label="t('接口协议')">
            <select v-model="form.protocol" class="proto-select">
              <option value="openai">{{ t('OpenAI Chat Completions（兼容中转站）') }}</option>
              <option value="anthropic">{{ t('Anthropic Messages（原生 /v1/messages）') }}</option>
            </select>
            <div class="field-hint proto-hint">{{ form.protocol === 'anthropic' ? t('将请求 /v1/messages 并使用 x-api-key / anthropic-version，适合 Anthropic 官方或 Anthropic 兼容端点。') : t('将请求 /chat/completions，适合绝大多数 OpenAI 兼容中转站与官方兼容端点。') }}</div>
          </UiField>
          <UiField :label="t('API 地址（Base URL）')">
            <UiInput v-model="form.base_url" :placeholder="form.protocol === 'anthropic' ? ANTH_URL_PH : BASE_URL_PH" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" />
          </UiField>
          <UiField :label="t('API Key')">
            <div class="key-field">
              <UiInput v-model="form.api_key" :type="keyVisible ? 'text' : 'password'" :placeholder="state.editingProvider ? t('已保存，留空则不修改') : t('粘贴服务商提供的 Key')" autocapitalize="off" autocorrect="off" spellcheck="false" />
              <button type="button" @click="keyVisible = !keyVisible">{{ keyVisible ? t('隐藏') : t('显示') }}</button>
            </div>
          </UiField>
        </div>

        <div class="form-step">
          <div class="form-step-title"><b>{{ t('初始模型') }} <em>{{ t('可选') }}</em></b></div>
          <UiField>
            <UiInput v-model="form.initialModel" :placeholder="t('例如：gpt-4o-mini、deepseek-chat')" autocapitalize="off" autocorrect="off" spellcheck="false" />
          </UiField>
        </div>

        <div class="provider-form-actions">
          <button type="button" class="primary-btn" :disabled="saving" @click="submitForm">
            {{ saving ? t('保存中…') : state.editingProvider ? t('保存修改') : t('保存并获取模型') }}
          </button>
          <p class="provider-form-note">{{ t('接口不支持模型列表时也不影响使用，可返回运营商分组手动添加模型。') }}</p>
        </div>
      </section>
  </UiSheet>
</template>

<style scoped>
.wb-free-card {
  margin: 12px 0;
  padding: 12px 14px;
  border: 1px solid rgba(0, 146, 115, 0.28);
  border-radius: 12px;
  background: rgba(0, 146, 115, 0.07);
}
.wb-free-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.wb-free-tag { font-size: 12px; color: #009273; font-weight: 600; }
.wb-free-desc { margin: 8px 0 6px; font-size: 12.5px; line-height: 1.55; opacity: 0.85; }
.wb-free-models { font-size: 12px; font-family: ui-monospace, Consolas, monospace; opacity: 0.75; word-break: break-all; }
.wb-free-warn { margin-top: 6px; font-size: 12px; color: #d97706; }
.wb-free-actions { margin-top: 10px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.wb-free-btn { padding: 7px 14px; border-radius: 8px; border: none; background: #009273; color: #fff; font-weight: 600; cursor: pointer; }
.wb-free-btn:disabled { opacity: 0.55; cursor: default; }
.wb-free-added { font-size: 12px; color: #009273; }
</style>
