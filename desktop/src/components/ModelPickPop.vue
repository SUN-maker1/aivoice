<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { state } from '../lib/state'
import { loadProviders, selectModel } from '../lib/api'
import { modelMeta } from '../lib/models'
import ThinkSlider from './ThinkSlider.vue'

/**
 * 模型选择弹层（图5 式）：运营商分组 → 模型行（当前打勾）→ 底部思考强度滑条。
 * 挂在输入栏模型 pill 上弹出，替代原先的全屏 ModelSheet 入口（后者设置里仍可进）。
 */
const emit = defineEmits<{ (e: 'close'): void }>()

const current = computed(() => state.cfg.model || '')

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

const tagsOf = (prov: any, m: string) => {
  const meta = modelMeta(prov.id, m)
  const tags: string[] = []
  if (Array.isArray(meta.caps) && meta.caps.includes('vision')) tags.push('视觉')
  return tags
}

/* 运营商 = 一级（可折叠），模型 = 二级。默认只展开当前模型所在组。
   只自动展开这一次：之后选模型/拖思考强度会刷新 providers，绝不能把用户折叠的组又顶开 */
const openGroups = ref<Set<number>>(new Set())
let groupsInited = false
watch(groups, (gs) => {
  if (groupsInited) return
  const real = gs.map((g, i) => ({ g, i })).filter((x) => x.g.prov)
  if (!real.length) return // 兜底组（当前模型）不消耗初始化，等真实运营商列表
  groupsInited = true
  real.forEach(({ g, i }) => {
    if (g.models.includes(current.value)) openGroups.value.add(i)
  })
  if (!openGroups.value.size) openGroups.value.add(real[0].i)
}, { immediate: true })
function toggleGroup(i: number) {
  if (openGroups.value.has(i)) openGroups.value.delete(i)
  else openGroups.value.add(i)
}

/* 弹层打开时确保运营商列表已加载（providers 是按需加载的，不拉就是空的） */
onMounted(() => {
  if (!state.providers.length) void loadProviders()
})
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
    <div class="mp-pop" role="dialog" aria-label="选择模型">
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
            <span v-for="t in tagsOf(g.prov, m)" :key="t" class="mp-tag">{{ t }}</span>
            <svg v-if="m === current" class="mp-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
          </button>
        </template>
      </div>
      <ThinkSlider />
    </div>
  </Teleport>
</template>

<style scoped>
/* 一级：运营商组头——加粗提亮，与二级模型行拉开层级 */
.mp-prov {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 9px 10px 6px;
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

.mp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
}
.mp-pop {
  position: fixed;
  left: 50%;
  bottom: 118px;
  transform: translateX(-50%);
  z-index: 91;
  width: min(400px, calc(100vw - 48px));
  max-height: min(62vh, 520px);
  overflow-y: auto;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: var(--shadow-pop);
  padding: 6px;
}
.mp-empty {
  padding: 26px 12px;
  text-align: center;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--txt-faint);
}
.mp-group {
  margin-bottom: 4px;
}
/* 二级：模型行——缩进两字符，挂在组头之下 */
.mp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px 8px 30px;
  border-radius: 10px;
  text-align: left;
  font-size: 13px;
  color: var(--txt-dim);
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
