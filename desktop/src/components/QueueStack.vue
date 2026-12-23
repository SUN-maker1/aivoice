<script setup lang="ts">
import { t } from '../lib/i18n'
/**
 * 排队队列（Kimi Code 式）：渲染在对话流里、右侧与用户消息同对齐——
 * 每条 = 蓝色↑圆圈（插队打断，同 Enter）+ 气泡 + 悬停编辑（放回输入框）。
 * 只显示当前对话的队列；并行生成时各对话排各的队。
 */
import { computed } from 'vue'
import { state, sendQueue, activeConv } from '../lib/state'
import { cancelChat } from '../lib/api'
import { toast } from '../lib/state'

const items = computed(() => {
  const cid = activeConv()?.id
  const out = sendQueue.map((q, i) => ({ q, i })).filter((x) => !x.q.convId || x.q.convId === cid)
  // 只保留每项在原数组里的索引，操作仍走 sendQueue
  return out
})

function stop() {
  cancelChat(null, activeConv()?.id || null)
  state.abort?.abort()
}

function jumpQueue(i: number) {
  // 插队：挪到队首并打断当前回答——收尾后队列立刻把它发出；已生成的部分留在历史里不丢
  const [q] = sendQueue.splice(i, 1)
  sendQueue.unshift(q)
  if (state.streaming) {
    stop()
    toast(t('已插队：打断当前回答，马上先答这条'))
  } else {
    toast(t('已挪到队首'))
  }
}

function editQueue(i: number) {
  // 编辑：从队列移除，文本/图片/附件经 prefill 放回输入框
  const q = sendQueue.splice(i, 1)[0]
  state.prefill = {
    text: q.text,
    seq: (state.prefill?.seq || 0) + 1,
    images: q.images ? [...q.images] : undefined,
    files: q.files ? [...q.files] : undefined,
  }
}
</script>

<template>
  <div v-if="items.length" class="msg user q-stack-msg">
    <div class="q-stack">
      <div class="q-head">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.5 5.5 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.5A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.5z" /></svg>
        <span>{{ t('队列 ·') }} <b>{{ items.length }}</b> {{ t('个任务等待发送') }}</span>
      </div>
      <div v-for="x in items" :key="x.i" class="q-row">
        <button class="q-bolt" :title="t('插队：打断当前回答，立刻先答这条（同 Enter）')" @click="jumpQueue(x.i)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
        </button>
        <span class="q-bubble" :title="x.q.text">{{ x.q.text || (x.q.images?.length ? t('图片') : t('文件')) }}</span>
        <button class="q-edit" :title="t('放回输入框编辑')" @click="editQueue(x.i)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 右侧纵向堆叠：整体靠右（父级 .msg.user 已 flex-end），与用户消息同一对齐线 */
.q-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  padding: 0 2px;
  font-size: 11.5px;
  margin-bottom: 10px;
}
.q-stack .q-head {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--txt-faint);
}
.q-stack .q-head b {
  color: var(--accent-text);
  font-weight: 600;
}
.q-stack .q-row {
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
}
.q-stack .q-bolt {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 50%;
  background: #2f7cf6;
  color: #fff;
  cursor: pointer;
  transition: filter 0.14s, transform 0.14s var(--ease-spring);
}
.q-stack .q-bolt:hover {
  filter: brightness(1.12);
  transform: translateY(-1px);
}
.q-stack .q-bubble {
  min-width: 0;
  max-width: min(340px, 60vw);
  padding: 6px 11px;
  border-radius: 12px;
  background: var(--bubble);
  border: 1px solid var(--line);
  color: var(--txt-dim);
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.q-stack .q-row:first-of-type .q-bubble {
  border-color: rgba(var(--accent-rgb), 0.35);
}
.q-stack .q-edit {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--txt-faint);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s, background 0.14s, color 0.14s;
}
.q-stack .q-row:hover .q-edit {
  opacity: 1;
}
.q-stack .q-edit:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
</style>
