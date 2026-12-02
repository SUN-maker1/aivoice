<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { state } from '../lib/state'
import { loadProviders, selectModel } from '../lib/api'
import { modelMeta, modelTier } from '../lib/models'
import ThinkSlider from './ThinkSlider.vue'
import Icon from './Icon.vue'

/**
 * 模型选择弹层：**贴着输入栏的模型胶囊向上弹出**（Kimi Code 式），
 * 不再是浮在窗口中央/左侧的独立面板。
 *   顶部搜索 → 中间运营商分组 + 模型行（可滚动）→ 底部思考强度滑条（固定）
 * 位置由 anchor（模型胶囊元素）算出：右边缘对齐、底边贴在胶囊上方。
 */
const props = defineProps<{ anchor?: HTMLElement | null }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const current = computed(() => state.cfg.model || '')
const currentTier = computed(() => modelTier(current.value))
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
  if (!gs.length && current.value) gs.push({ prov: null as any, label: '当前模型', models: [current.value] })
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
  if (Array.isArray(meta.caps) && meta.caps.includes('vision')) tags.push('视觉')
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

/* ---------------- 定位：贴在胶囊上方，右边缘对齐 ---------------- */
const popStyle = ref<Record<string, string>>({})
const POP_W = 360

function place() {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = Math.min(POP_W, vw - 24)
  let left = (vw - w) / 2
  let bottom = 120
  let maxH = Math.min(520, vh - 160)
  const el = props.anchor
  if (el) {
    const r = el.getBoundingClientRect()
    left = Math.min(Math.max(12, r.right - w), vw - w - 12)
    bottom = Math.max(12, vh - r.top + 10)
    // 上方留 56px（标题栏 + 一点呼吸），再高就内部滚动
    maxH = Math.min(520, Math.max(240, r.top - 56))
  }
  popStyle.value = {
    left: left + 'px',
    width: w + 'px',
    bottom: bottom + 'px',
    maxHeight: maxH + 'px',
  }
}

/* ---------------- 打开 / 关闭 ---------------- */
onMounted(() => {
  if (!state.providers.length) void loadProviders()
  place()
  window.addEventListener('resize', place)
  window.addEventListener('keydown', onKey)
  nextTick(() => searchEl.value?.focus())
})
onUnmounted(() => {
  window.removeEventListener('resize', place)
  window.removeEventListener('keydown', onKey)
})
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
  }
}

const picking = ref(false)
async function pick(prov: any, m: string) {
  if (picking.value) return
  if (!prov) return
  picking.value = true
  try {
    await selectModel(prov.id, m)
    if (window.innerWidth < 720) emit('close')
  } finally {
    picking.value = false
  }
}

function close() {
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <div class="mp-backdrop" @click="close"></div>
    <div class="mp-pop" :style="popStyle" role="dialog" aria-label="选择模型">
      <div class="mp-head">
        <div class="mp-search">
          <Icon name="search" :size="14" />
          <input ref="searchEl" v-model="q" placeholder="搜索模型…" spellcheck="false" autocomplete="off" />
          <button v-if="q" class="mp-clear" aria-label="清空" @click="q = ''"><Icon name="close" :size="12" /></button>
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
            <span v-if="modelTier(h.model) === 'lite'" class="mp-tier">轻量</span>
            <span class="mp-prov-tag">{{ h.label }}</span>
            <svg v-if="h.model === current" class="mp-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
          </button>
          <div v-if="!hits.length" class="mp-empty">没有匹配「{{ q }}」的模型</div>
        </template>

        <!-- 常态：运营商分组 -->
        <template v-else>
          <div v-if="!groups.length" class="mp-empty">还没有配置模型<br />到「设置 → 模型接口」添加</div>
          <div v-for="(g, gi) in groups" :key="g.prov?.id || g.label" class="mp-group">
            <button class="mp-prov" :aria-expanded="openGroups.has(gi)" @click="toggleGroup(gi)">
              <svg class="mp-chev" :class="{ open: openGroups.has(gi) }" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              <span class="mp-prov-name">{{ g.label }}</span>
              <span class="mp-prov-n">{{ g.models.length }}</span>
            </button>
            <template v-if="openGroups.has(gi)">
              <button
                v-for="m in g.models"
                :key="m"
                class="mp-row"
                :class="{ cur: m === current }"
                @click="pick(g.prov, m)"
              >
                <span class="mp-name">{{ m }}</span>
                <span v-if="modelTier(m) === 'lite'" class="mp-tier">轻量</span>
                <span v-for="t in tagsOf(g.prov, m)" :key="t" class="mp-tag">{{ t }}</span>
                <svg v-if="m === current" class="mp-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
              </button>
            </template>
          </div>
        </template>
      </div>

      <div class="mp-foot">
        <div v-if="currentTier === 'lite'" class="mp-tip">
          轻量模型：聊天够用，复杂改码 / 多步工具调用容易不稳，建议换 Pro 档
        </div>
        <ThinkSlider />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
}
/* 贴胶囊向上弹出的面板：高度由定位逻辑算，内部列表滚动、底部滑条固定 */
.mp-pop {
  position: fixed;
  z-index: 91;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: var(--shadow-pop);
  animation: mp-in 0.16s var(--ease) both;
  transform-origin: bottom right;
}
@keyframes mp-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.mp-head {
  flex: none;
  padding: 8px 8px 4px;
}
.mp-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 8px;
  border-radius: 9px;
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
  min-height: 0;
  overflow-y: auto;
  padding: 2px 6px 6px;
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
/* 二级：模型行 */
.mp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px 8px 30px;
  border-radius: 9px;
  text-align: left;
  font-size: 13px;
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
