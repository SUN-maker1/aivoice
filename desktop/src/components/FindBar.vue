<script setup lang="ts">
import { t } from '../lib/i18n'
import { nextTick, ref, watch } from 'vue'
import { state, ui } from '../lib/state'
import Icon from './Icon.vue'

/** Ctrl+F 对话内查找：VSCode 式——文本级精确匹配 + 高亮 + 计数 + 逐个跳转。
 *  用 CSS Custom Highlight API 直接在 DOM 文本节点上标记，不侵入 markdown 渲染。 */

const q = ref('')
const cur = ref(0)
const inp = ref<HTMLInputElement | null>(null)
const caseSensitive = ref(false)
const msgList = ref<HTMLElement | null>(null)

interface Hit { midx: number; textNode: Text; start: number; end: number }
const hits = ref<Hit[]>([])

/** 重新扫描所有消息 DOM 的文本节点，建立精确匹配列表 */
function scan() {
  const k = q.value
  hits.value = []
  if (!k || !msgList.value || !(CSS as any).highlights) return
  const needle = caseSensitive.value ? k : k.toLowerCase()
  const walker = document.createTreeWalker(msgList.value, NodeFilter.SHOW_TEXT)
  let node: Text | null
  while ((node = walker.nextNode() as Text | null)) {
    // 跳过查找栏自身的文本
    if ((node.parentElement?.closest('.findbar'))) continue
    const raw = node.data
    const hay = caseSensitive.value ? raw : raw.toLowerCase()
    let from = 0
    while (from <= hay.length - needle.length) {
      const at = hay.indexOf(needle, from)
      if (at < 0) break
      const el = node.parentElement
      const midx = el?.closest('.msg')?.getAttribute('data-midx')
      if (midx != null) hits.value.push({ midx: Number(midx), textNode: node, start: at, end: at + k.length })
      from = at + Math.max(1, k.length)
      if (hits.value.length >= 3000) break
    }
  }
  applyHighlights()
}

function applyHighlights() {
  const store = (CSS as any).highlights
  if (!store) return
  store.delete('aivoice-find')
  store.delete('aivoice-find-cur')
  if (!hits.value.length) return
  const all = new (window as any).Highlight()
  for (const h of hits.value) {
    try { const r = document.createRange(); r.setStart(h.textNode, h.start); r.setEnd(h.textNode, h.end); all.add(r) } catch { /* 节点被重渲染，跳过 */ }
  }
  store.set('aivoice-find', all)
  const one = hits.value[cur.value]
  if (one) {
    const curHl = new (window as any).Highlight()
    try { const r = document.createRange(); r.setStart(one.textNode, one.start); r.setEnd(one.textNode, one.end); curHl.add(r) } catch { /* ignore */ }
    store.set('aivoice-find-cur', curHl)
  }
}

function clearHighlights() {
  const store = (CSS as any).highlights
  if (!store) return
  store.delete('aivoice-find')
  store.delete('aivoice-find-cur')
}

function jump(n: number) {
  const list = hits.value
  if (!list.length) return
  cur.value = ((n % list.length) + list.length) % list.length
  const hit = list[cur.value]
  applyHighlights()
  const el = document.querySelector(`.msg[data-midx="${hit.midx}"]`) as HTMLElement | null
  if (!el) return
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  // 精确滚动到命中文本所在位置
  try {
    const r = document.createRange()
    r.setStart(hit.textNode, hit.start)
    r.setEnd(hit.textNode, hit.end)
    const rect = r.getBoundingClientRect()
    if (rect.height) window.scrollBy({ top: rect.top - window.innerHeight / 2, behavior: 'smooth' })
  } catch { /* ignore */ }
}

watch(q, () => { cur.value = 0; nextTick(scan) })
watch(caseSensitive, () => { cur.value = 0; nextTick(scan) })
watch(
  () => ui.findOpen,
  (open) => {
    if (open) nextTick(() => {
      inp.value?.focus()
      inp.value?.select()
      msgList.value = document.getElementById('messages')
      scan()
    })
    else clearHighlights()
  },
)
watch(() => state.activeId, () => { q.value = ''; cur.value = 0; clearHighlights() })

function close() {
  ui.findOpen = false
  q.value = ''
  clearHighlights()
}
</script>

<template>
  <Transition name="findbar">
    <div v-if="ui.findOpen" class="findbar" @keydown.esc.prevent.stop="close">
      <Icon name="search" :size="14" class="fb-ico" />
      <input
        ref="inp"
        v-model="q"
        type="text"
        :placeholder="t('在本对话中查找…')"
        autocomplete="off"
        spellcheck="false"
        @keydown.enter.prevent="jump(cur + (hits.length ? 1 : 0))"
        @keydown.shift.enter.prevent="jump(cur - 1)"
      />
      <span class="fb-count" :class="{ none: q.trim() && !hits.length }">
        {{ hits.length ? `${cur + 1}/${hits.length}` : q.trim() ? '0/0' : '' }}
      </span>
      <button class="fb-btn" :class="{ on: caseSensitive }" :title="t('区分大小写')" @click="caseSensitive = !caseSensitive">Aa</button>
      <button class="fb-btn" :title="t('上一个（Shift+Enter）')" :disabled="!hits.length" @click="jump(cur - 1)">
        <Icon name="chevron-up" :size="14" />
      </button>
      <button class="fb-btn" :title="t('下一个（Enter）')" :disabled="!hits.length" @click="jump(cur + 1)">
        <Icon name="chevron-down" :size="14" />
      </button>
      <button class="fb-btn" :title="t('关闭（Esc）')" @click="close"><Icon name="close" :size="14" /></button>
    </div>
  </Transition>
</template>

<style scoped>
.findbar {
  position: absolute;
  top: 8px;
  right: 16px;
  z-index: var(--z-find);
  display: flex;
  align-items: center;
  gap: 4px;
  height: 36px;
  padding: 0 6px 0 10px;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
}
.fb-ico { color: var(--txt-faint); flex: none; }
.findbar input {
  width: 180px;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  color: var(--txt);
  font-size: 13px;
}
.findbar input::placeholder { color: var(--txt-faint); }
.fb-count {
  flex: none;
  min-width: 38px;
  text-align: center;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.fb-count.none { color: var(--danger); }
.fb-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  color: var(--txt-dim);
  font-size: 11px;
}
.fb-btn:hover:not(:disabled) { background: var(--surface-3); color: var(--txt); }
.fb-btn.on { background: var(--accent); color: var(--accent-text); }
.fb-btn:disabled { opacity: 0.35; }
.findbar-enter-active, .findbar-leave-active { transition: opacity 0.14s ease, transform 0.16s var(--ease); }
.findbar-enter-from, .findbar-leave-to { opacity: 0; transform: translateY(-6px); }
</style>

<style>
/* Custom Highlight 的样式必须写在非 scoped 里（伪元素不属于组件 DOM） */
::highlight(aivoice-find) { background-color: rgba(234, 92, 0, .42); color: inherit; }
::highlight(aivoice-find-cur) { background-color: #e5c07b; color: #1f1f1f; outline: 1px solid #d19a66; }
</style>
