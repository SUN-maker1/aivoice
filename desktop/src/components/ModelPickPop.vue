<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { state, ui, toast } from '../lib/state'
import { loadProviders, selectModel, openModelSheet, updateProviderModels } from '../lib/api'
import { modelMeta, modelTier } from '../lib/models'
import Icon from './Icon.vue'
import UiPopover from './ui/UiPopover.vue'

/**
 * 模型选择弹层：**贴着输入栏的模型胶囊弹出**（Kimi Code 式），
 * 不再是浮在窗口中央/左侧的独立面板。
 *   顶部搜索 → 运营商分组 + 模型行（可滚动）→ 底部「添加运营商」
 * 只干「选模型」一件事；思考强度在模型胶囊的档位小标上单独弹小层（Codex 式），
 * 模型再多也不会把滑条顶没。方向自动：上方放不下/下方更宽就翻到下方（lib/popover.ts）。
 */
const props = defineProps<{ open?: boolean; anchor?: HTMLElement | null }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const current = computed(() => state.cfg.model || '')
const q = ref('')
const searchEl = ref<HTMLInputElement | null>(null)

const groups = computed(() => {
  const gs = state.providers
    .map((p) => ({
      prov: p,
      label: p.name || p.id,
      models: (p.models || []) as string[],
    }))
    .filter((g) => g.models.length)
  // 兜底：运营商/模型列表还没加载出来时，至少把当前模型摆出来
  if (!gs.length && current.value) gs.push({ prov: null as any, label: t('当前模型'), models: [current.value] })
  return gs
})

/** 搜索：跨运营商拍平，行尾带上运营商名，方便区分同名模型 */
const hits = computed(() => {
  const k = q.value.trim().toLowerCase()
  if (!k) return []
  const out: { prov: any; model: string; label: string }[] = []
  for (const g of groups.value) {
    for (const m of g.models) {
      if (m.toLowerCase().includes(k)) out.push({ prov: g.prov, model: m, label: g.label })
    }
  }
  return out.slice(0, 60)
})

const tagsOf = (prov: any, m: string) => {
  const meta = modelMeta(prov?.id || '', m)
  const tags: string[] = []
  if (Array.isArray(meta.caps) && meta.caps.includes('vision')) tags.push(t('看图'))
  if (Array.isArray(meta.caps) && meta.caps.includes('reasoning')) tags.push(t('推理'))
  return tags
}

/* 运营商 = 一级（可折叠），模型 = 二级。默认只展开当前模型所在组。
   只自动展开这一次：之后选模型/拖思考强度会刷新 providers，绝不能把用户折叠的组又顶开 */
const openGroups = ref<Set<number>>(new Set())
let groupsInited = false
watch(
  groups,
  (gs) => {
    if (groupsInited) return
    const real = gs.map((g, i) => ({ g, i })).filter((x) => x.g.prov)
    if (!real.length) return // 兜底组（当前模型）不消耗初始化，等真实运营商列表
    groupsInited = true
    real.forEach(({ g, i }) => {
      if (g.models.includes(current.value)) openGroups.value.add(i)
    })
    if (!openGroups.value.size) openGroups.value.add(real[0].i)
  },
  { immediate: true },
)
function toggleGroup(i: number) {
  if (openGroups.value.has(i)) openGroups.value.delete(i)
  else openGroups.value.add(i)
}

/* ---------------- 基于已有运营商加模型：只填模型 ID，复用已有 base_url / api_key ---------------- */
const addBoxFor = ref<string | null>(null)
const addModelName = ref('')
const addingModel = ref(false)
function toggleAddBox(id: string) {
  if (addBoxFor.value === id) {
    addBoxFor.value = null
    return
  }
  addBoxFor.value = id
  addModelName.value = ''
  nextTick(() => addInputEl.value?.focus())
}
const addInputEl = ref<HTMLInputElement | null>(null)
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
  if (addingModel.value) return
  addingModel.value = true
  try {
    await updateProviderModels(prov.id, [...(prov.models || []), name])
    toast(t('已添加') + ' ' + name)
    addModelName.value = ''
    addBoxFor.value = null
    // 刷新后新模型出现在分组里；保持该组展开
    await loadProviders()
    const gi = groups.value.findIndex((g) => g.prov?.id === prov.id)
    if (gi >= 0) openGroups.value.add(gi)
  } catch (e: any) {
    toast(e?.message || t('添加失败'))
  } finally {
    addingModel.value = false
  }
}

/** 从浮层直达「添加运营商」表单：关掉浮层，打开模型面板并进表单页（复用现有表单） */
function addProvider() {
  close()
  openModelSheet('add')
}

/* ---------------- 打开 / 关闭：定位、进退场、Esc、点外面全交给 UiPopover ---------------- */
watch(
  () => props.open,
  (v) => {
    if (!v) return
    // 每次打开都重拉：模型元数据（窗口/vision caps）可能刚被上游刷新过，
    // providers 已有内容时跳过加载会让视觉标注/窗口显示停留在旧值
    void loadProviders()
    nextTick(() => searchEl.value?.focus())
  },
)

const picking = ref(false)
async function pick(prov: any, m: string) {
  if (picking.value) return
  if (!prov) return
  picking.value = true
  try {
    const ok = await selectModel(prov.id, m)
    // 选中即关弹层（桌面端也一样）：留着只会挡住输入栏，没有别的用处
    if (ok !== false) close()
  } finally {
    picking.value = false
  }
}

function close() {
  if (ui.focus === 'pop:model') ui.focus = ''
  emit('close')
}
function onAddModelEnter(e: KeyboardEvent, prov: any) {
  if (e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  void submitAddModel(prov)
}
</script>

<template>
  <UiPopover
    :open="!!open"
    :anchor="anchor"
    align="end"
    :width="460"
    :height="420"
    :max-height="620"
    :top-reserve="46"
    :scroll="false"
    z="calc(var(--z-code) + 1)"
    :style="{ '--ui-pop-radius': '16px', '--ui-pop-bg': 'var(--sheet)' }"
    :label="t('选择模型')"
    @close="close"
  >
      <div class="mp-head">
        <div class="mp-search">
          <Icon name="search" :size="14" />
          <input ref="searchEl" v-model="q" :placeholder="t('搜索模型…')" spellcheck="false" autocomplete="off" />
          <button v-if="q" class="mp-clear" :aria-label="t('清空')" @click="q = ''"><Icon name="close" :size="12" /></button>
        </div>
      </div>

      <div class="mp-list">
        <!-- 搜索态：拍平列表 -->
        <template v-if="q.trim()">
          <button
            v-for="h in hits"
            :key="h.label + '/' + h.model"
            class="mp-row flat"
            :class="{ cur: h.model === current }"
            @click="pick(h.prov, h.model)"
          >
            <span class="mp-name">{{ h.model }}</span>
            <span v-if="modelTier(h.model) === 'lite'" class="mp-tier">{{ t('轻量') }}</span>
            <span v-for="tg in tagsOf(h.prov, h.model)" :key="tg" class="mp-tag">{{ tg }}</span>
            <span class="mp-prov-tag">{{ h.label }}</span>
            <svg v-if="h.model === current" class="mp-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
          </button>
          <div v-if="!hits.length" class="mp-empty">{{ t('没有匹配') }}「{{ q }}」{{ t('的模型') }}</div>
        </template>

        <!-- 常态：运营商分组 -->
        <template v-else>
          <div v-if="!groups.length" class="mp-empty">{{ t('还没有配置模型') }}<br />{{ t('到「设置 → 模型接口」添加') }}</div>
          <div v-for="(g, gi) in groups" :key="g.prov?.id || g.label" class="mp-group">
            <button class="mp-prov" :aria-expanded="openGroups.has(gi)" @click="toggleGroup(gi)">
              <svg class="mp-chev" :class="{ open: openGroups.has(gi) }" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              <span class="mp-prov-name">{{ g.label }}</span>
              <span class="mp-prov-n">{{ g.models.length }}</span>
            </button>
            <template v-if="openGroups.has(gi) && g.prov">
              <div class="mp-add-row">
                <button class="mp-add-btn" @click="toggleAddBox(g.prov.id)">＋ {{ t('添加模型') }}</button>
              </div>
              <div v-if="addBoxFor === g.prov.id" class="mp-add-box">
                <input
                  ref="addInputEl"
                  v-model="addModelName"
                  type="text"
                  :placeholder="t('输入完整模型 ID')"
                  spellcheck="false"
                  autocomplete="off"
                  :disabled="addingModel"
                  @keydown.enter="onAddModelEnter($event, g.prov)"
                />
                <button type="button" :disabled="addingModel" @click="submitAddModel(g.prov)">{{ addingModel ? t('添加中…') : t('添加') }}</button>
              </div>
            </template>
            <template v-if="openGroups.has(gi)">
              <button
                v-for="m in g.models"
                :key="m"
                class="mp-row"
                :class="{ cur: m === current }"
                @click="pick(g.prov, m)"
              >
                <span class="mp-name">{{ m }}</span>
                <span v-if="modelTier(m) === 'lite'" class="mp-tier">{{ t('轻量') }}</span>
                <span v-for="tg in tagsOf(g.prov, m)" :key="tg" class="mp-tag">{{ tg }}</span>
                <svg v-if="m === current" class="mp-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
              </button>
            </template>
          </div>
        </template>
      </div>

      <div class="mp-foot">
        <button type="button" class="mp-add-provider" @click="addProvider">
          <span>＋</span>{{ t('添加运营商') }}
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </button>
        <!-- 思考强度已拆到模型胶囊的档位小标上（点击弹出独立小滑层，Codex 式）：
             这个弹层只干「选模型」一件事，模型再多也不会把滑条顶没 -->
      </div>
  </UiPopover>
</template>

<style scoped>
/* 弹层的定位 / 外观 / 进退场由 UiPopover 统一负责（圆角与底色用 style 变量传）；
   这里只管内部：列表自己滚、底部思考滑条固定 */
.mp-head {
  flex: none;
  padding: 8px 8px 4px;
}
.mp-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt-faint);
}
.mp-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--txt);
  font-size: 12.5px;
  font-family: inherit;
}
.mp-search input::placeholder {
  color: var(--txt-faint);
}
.mp-clear {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  color: var(--txt-faint);
}
.mp-clear:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.mp-list {
  flex: 1 1 auto;
  /* min-height 必须给 0：输入框在窗口底部时，弹层上方空间可能只有 ~350px，
     列表带着 220px 最小高度会把 footer（添加运营商/思考强度滑条）顶出可视区被裁掉——
     flex 收缩优先保 footer，列表变矮自己滚 */
  min-height: 0;
  overflow-y: auto;
  padding: 2px 8px 8px;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--w-rgb), 0.16) transparent;
}
.mp-list::-webkit-scrollbar {
  width: 8px;
}
.mp-list::-webkit-scrollbar-thumb {
  background: rgba(var(--w-rgb), 0.16);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}
.mp-foot {
  flex: none;
  border-top: 1px solid var(--line);
  padding: 8px 8px 8px;
  /* 与弹层同底色：长列表滚动时内容绝不从 footer 底下透出来 */
  background: var(--sheet);
}
/* footer 自己带分隔线了，滑条内部那条去掉，避免双横线；内边距与 footer 对齐 */
.mp-foot :deep(.ts-root) {
  border-top: 0;
  padding: 4px 8px 6px;
}
.mp-add-provider {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  margin-bottom: 6px;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px dashed var(--line);
  background: transparent;
  color: var(--txt-dim);
  font-size: 12px;
  cursor: pointer;
}
.mp-add-provider span {
  font-size: 14px;
  color: var(--accent-bright);
}
.mp-add-provider svg {
  margin-left: auto;
  opacity: 0.6;
}
.mp-add-provider:hover {
  border-color: var(--accent);
  color: var(--txt);
  background: rgba(var(--accent-rgb), 0.07);
}
/* 打包 EXE 里点击后按钮保持 :focus，Chromium 默认焦点环是一个实蓝框（用户报「界面很奇怪」）：
   关掉默认环，焦点态用与 hover 一致的弱高亮表达 */
.mp-add-provider:focus {
  outline: none;
}
.mp-add-provider:focus-visible {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.07);
  color: var(--txt);
}

/* 一级：运营商组头 */
.mp-prov {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 8px 10px 5px;
  border: none;
  background: transparent;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--txt-dim);
  cursor: pointer;
  text-align: left;
}
.mp-prov:hover {
  color: var(--txt);
}
.mp-chev {
  transition: transform 0.15s var(--ease);
}
.mp-chev.open {
  transform: rotate(90deg);
}
.mp-prov-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-prov-n {
  flex: none;
  font-weight: 500;
  opacity: 0.7;
}
.mp-empty {
  padding: 22px 12px;
  text-align: center;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--txt-faint);
}
.mp-group {
  margin-bottom: 2px;
}
/* 基于已有运营商加模型：组头下方的小入口 + 内联输入框 */
.mp-add-row {
  padding: 0 10px 4px 30px;
}
.mp-add-btn {
  border: 0;
  background: transparent;
  padding: 3px 0;
  font-size: 11.5px;
  color: var(--accent-bright);
  cursor: pointer;
}
.mp-add-btn:hover {
  text-decoration: underline;
}
.mp-add-box {
  display: flex;
  gap: 6px;
  padding: 4px 10px 6px 30px;
}
.mp-add-box input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}
.mp-add-box input:focus {
  border-color: var(--accent);
}
.mp-add-box button {
  flex: none;
  height: 28px;
  padding: 0 12px;
  border-radius: 7px;
  border: 0;
  background: var(--accent);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}
.mp-add-box button:disabled {
  opacity: 0.5;
  cursor: default;
}
/* 二级：模型行 */
.mp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 8px 10px 8px 30px;
  border-radius: 9px;
  text-align: left;
  font-size: 13.5px;
  color: var(--txt-dim);
}
.mp-row.flat {
  padding-left: 10px;
}
.mp-row:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.mp-row.cur {
  color: var(--txt);
  font-weight: 600;
}
.mp-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-prov-tag {
  flex: none;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.mp-tier {
  flex: none;
  font-size: 10px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 6px;
  color: var(--txt-faint);
  border: 1px solid var(--line);
}
.mp-tip {
  margin: 0 2px 8px;
  padding: 7px 9px;
  border-radius: 9px;
  background: rgba(var(--accent-rgb), 0.09);
  border: 1px solid rgba(var(--accent-rgb), 0.18);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--txt-dim);
}
.mp-tag {
  flex: none;
  font-size: 10px;
  color: var(--accent-bright);
  border: 1px solid rgba(var(--accent-rgb), 0.3);
  border-radius: 6px;
  padding: 0 5px;
  line-height: 15px;
}
.mp-check {
  flex: none;
  color: var(--accent);
}
</style>
