<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed } from 'vue'
import { ui } from '../lib/state'

/**
 * 右面板「进度」页（Kimi Code「当前进度」式）：
 * 会话级 todo_write 清单——AI 干活时维护，跨轮保留，打勾实时反映。
 */
const items = computed(() => ((ui as any).todoCur || []) as { text: string; done: boolean }[])
const done = computed(() => items.value.filter((i) => i.done).length)
</script>

<template>
  <div class="tp">
    <div v-if="!items.length" class="tp-none">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h12M9 12h12M9 18h12" /><path d="M4 5.5l1 1L6.5 5M4 11.5l1 1L6.5 11M4 17.5l1 1L6.5 17" /></svg>
      <b>{{ t('还没有任务清单') }}</b>
      <p>{{ t('交给 AI 一个多步骤任务后，它会用 todo_write 把计划列在这里，完成一项勾一项。') }}</p>
    </div>
    <template v-else>
      <div class="tp-head">{{ t('当前进度 {done}/{total}', { done: String(done), total: String(items.length) }) }}</div>
      <div class="tp-list">
        <div v-for="(it, i) in items" :key="i" class="tp-row" :class="{ on: it.done }">
          <span class="tp-box">
            <svg v-if="it.done" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
          </span>
          <span class="tp-text">{{ it.text }}</span>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.tp {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.tp-none {
  margin: auto;
  padding: 30px 20px;
  text-align: center;
  color: var(--txt-faint);
}
.tp-none b {
  display: block;
  margin: 10px 0 6px;
  color: var(--txt-dim);
  font-size: 13px;
}
.tp-none p {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
}
.tp-head {
  padding: 12px 14px 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--txt-dim);
}
.tp-list {
  padding: 0 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tp-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 8px;
  border-radius: 9px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--txt);
}
.tp-row.on {
  color: var(--txt-faint);
}
.tp-row.on .tp-text {
  text-decoration: line-through;
  text-decoration-color: var(--line);
}
.tp-box {
  flex: none;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  border-radius: 50%;
  border: 1.5px solid var(--line);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
}
.tp-row.on .tp-box {
  background: var(--diff-add);
  border-color: var(--diff-add);
}
.tp-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
</style>
