<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { activeConv, state } from '../lib/state'

/**
 * 右侧问答导航条（WorkBuddy 式）：
 * - 每一轮「提问」在屏幕右缘生成一条小横杠，当前浏览到的那轮加长并点亮
 * - 点击横杠区 → 问答列表从右侧丝滑滑出，点选任意一轮直接平滑跳到该轮提问开头
 * - 问答少于 2 轮时不显示（没什么可导航的）
 */
const messages = computed(() => activeConv()?.messages || [])
const turns = computed(() => {
  const out: { i: number; text: string }[] = []
  messages.value.forEach((m, i) => {
    if (m.role === 'user') out.push({ i, text: (m.content || '').replace(/\s+/g, ' ').trim() })
  })
  return out
})
const open = ref(false)
const active = ref(0)
const dense = computed(() => turns.value.length > 14)

let sc: HTMLElement | null = null
let raf = 0

function userEls(): HTMLElement[] {
  return Array.from(document.querySelectorAll('#messages > .msg.user')) as HTMLElement[]
}

function measure() {
  if (!sc) return
  const els = userEls()
  if (!els.length) return
  const threshold = sc.getBoundingClientRect().top + Math.min(150, sc.clientHeight * 0.28)
  let idx = 0
  els.forEach((el, k) => {
    if (el.getBoundingClientRect().top <= threshold) idx = k
  })
  active.value = idx
}

function onScroll() {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    measure()
  })
}

function toggle() {
  open.value = !open.value
  navigator.vibrate?.(6)
}

function jump(k: number) {
  const els = userEls()
  const el = els[Math.min(k, els.length - 1)]
  if (!el || !sc) return
  const top = sc.scrollTop + el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 10
  sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  open.value = false
  navigator.vibrate?.(8)
  // 闪一下高亮，让用户看清落在哪一轮
  el.classList.remove('qa-flash')
  void el.offsetWidth
  el.classList.add('qa-flash')
  setTimeout(() => el.classList.remove('qa-flash'), 1300)
}

watch(
  () => state.activeId,
  () => {
    open.value = false
    nextTick(measure)
  },
)
watch(() => messages.value.length, () => nextTick(measure))

onMounted(() => {
  sc = document.getElementById('scroller')
  sc?.addEventListener('scroll', onScroll, { passive: true })
  nextTick(measure)
})
onBeforeUnmount(() => {
  sc?.removeEventListener('scroll', onScroll)
  if (raf) cancelAnimationFrame(raf)
})
</script>

<template>
  <div v-if="turns.length >= 2" class="qa-rail-wrap">
    <div v-if="open" class="qa-backdrop" @click="open = false" />

    <div class="qa-rail" :class="{ dense }">
      <button
        v-for="(t, k) in turns"
        :key="t.i"
        class="qa-bar-btn"
        :aria-label="`第 ${k + 1} 轮问答`"
        :title="t.text.slice(0, 60)"
        @click="toggle"
      >
        <i class="qa-bar" :class="{ on: k === active }" />
      </button>
    </div>

    <transition name="qa-pop">
      <div v-if="open" class="qa-panel">
        <div class="qa-head">
          <span>问答导航</span>
          <b>{{ turns.length }} 轮</b>
        </div>
        <div class="qa-list">
          <button
            v-for="(t, k) in turns"
            :key="t.i"
            class="qa-item"
            :class="{ on: k === active }"
            @click="jump(k)"
          >
            <span class="no">{{ k + 1 }}</span>
            <span class="q">{{ t.text || '（图片/文件消息）' }}</span>
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.qa-rail-wrap {
  position: fixed;
  inset: 0;
  z-index: 32;
  pointer-events: none;
}
.qa-backdrop {
  position: absolute;
  inset: 0;
  pointer-events: auto;
}
.qa-rail {
  position: absolute;
  right: 3px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 10px 2px;
  pointer-events: auto;
}
.qa-bar-btn {
  width: 20px;
  height: 12px;
  padding: 0;
  border: 0;
  background: none;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.qa-bar {
  width: 13px;
  height: 3px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--txt) 26%, transparent);
  transition: width 0.25s, background 0.25s;
}
.qa-bar.on {
  width: 18px;
  background: var(--accent);
}
.qa-rail.dense .qa-bar-btn {
  height: 8px;
}
.qa-rail.dense .qa-bar {
  width: 10px;
  height: 2px;
}
.qa-rail.dense .qa-bar.on {
  width: 14px;
}

.qa-panel {
  position: absolute;
  right: 24px;
  top: 50%;
  width: min(300px, 78vw);
  max-height: 56vh;
  display: flex;
  flex-direction: column;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  overflow: hidden;
  pointer-events: auto;
  transform-origin: right center;
}
.qa-head {
  flex: none;
  padding: 12px 14px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--txt-faint);
}
.qa-head b {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt-dim);
}
.qa-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  padding: 0 8px calc(10px + var(--safe-b, 0px));
}
.qa-item {
  width: 100%;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px;
  border: 0;
  border-radius: 12px;
  background: none;
  text-align: left;
  color: var(--txt);
  cursor: pointer;
}
.qa-item.on {
  background: color-mix(in srgb, var(--accent) 13%, transparent);
}
.qa-item .no {
  flex: none;
  width: 20px;
  height: 20px;
  margin-top: 1px;
  border-radius: 7px;
  background: var(--surface-2);
  color: var(--txt-dim);
  font-size: 11px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.2s, color 0.2s;
}
.qa-item.on .no {
  background: var(--accent);
  color: #fff;
}
.qa-item .q {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 从右侧向左滑出 */
.qa-pop-enter-active,
.qa-pop-leave-active {
  transition: transform 0.3s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.22s;
}
.qa-pop-enter-from,
.qa-pop-leave-to {
  transform: translateX(16px);
  opacity: 0;
}
</style>

<style>
/* 全局：跳转后目标轮的高亮闪烁（MessageRow 的 DOM 不在本组件 scoped 范围内） */
.msg.qa-flash {
  animation: qaFlash 1.25s ease both;
  border-radius: 14px;
}
@keyframes qaFlash {
  0% {
    background: transparent;
  }
  22% {
    background: color-mix(in srgb, var(--accent) 15%, transparent);
  }
  100% {
    background: transparent;
  }
}
</style>
