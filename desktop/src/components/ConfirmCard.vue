<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, activeConv, toast } from '../lib/state'
import { answerConfirm } from '../lib/api'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'

/**
 * 写入 / 命令确认条（Kimi Code 式）：贴着输入框正上方的一条紧凑卡片，
 * 显示「改哪个文件/执行什么命令」，右侧 拒绝 / 本次都允许 / 允许 三档。
 * 改动计数与 diff 不在确认阶段展示——任务结束后输入栏的 Changed 胶囊统一汇总。
 * 服务端在用户拍板前一直挂起，写入不会发生。
 *
 * 只有发起等待的那个对话是当前对话时才显示：防止 A 对话的卡串到 B 对话。
 */
const data = computed(() => {
  const card = state.pendingConfirm
  const cur = activeConv()?.id || ''
  return card && card.convId === cur ? card : null
})

const busy = ref(false)

watch(
  () => data.value?.id,
  () => {
    busy.value = false
  },
  { immediate: true },
)

const kindLabel = computed(() => {
  const c = data.value
  if (!c) return ''
  return c.cmd ? t('执行命令') : c.batch ? t('批量替换') : t('写入文件')
})

const target = computed(() => {
  const c = data.value
  if (!c) return ''
  return c.cmd || c.path || c.ws
})

async function decide(ok: boolean, session = false) {
  const c = data.value
  if (!c || busy.value) return
  busy.value = true
  try {
    await answerConfirm(c.id, ok, session)
  } finally {
    // 请求失败也要复位：不然按钮永久禁用，看起来就是「点了没反应」
    busy.value = false
  }
  toast(session ? t('本次会话的同类操作自动放行') : ok ? (c.cmd ? t('已批准执行') : t('已批准写入')) : t('已拒绝'))
}

/** 拒绝并说明原因：拒绝后把「为什么拒绝 + 怎么改」预填进输入框，
 *  用户确认措辞后发送，AI 就能拿到精确反馈，而不是只收到一个冷冰冰的「拒绝」。 */
const rejectOpen = ref(false)
const rejectReason = ref('')
function openReject() {
  rejectReason.value = ''
  rejectOpen.value = !rejectOpen.value
}
async function rejectWithReason() {
  const c = data.value
  const why = rejectReason.value.trim()
  if (!c || busy.value || !why) return
  await decide(false)
  rejectOpen.value = false
  const scope = c.cmd ? t('命令「{cmd}」', { cmd: c.cmd }) : t('对「{path}」的写入', { path: c.path || c.ws || t('文件') })
  state.prefill = {
    text: t('我拒绝了{scope}。原因：{why}。请按这个反馈调整方案，需要重新执行时再向我确认。', { scope, why }),
    seq: Date.now(),
  }
}
watch(() => data.value?.id, () => { rejectOpen.value = false })

/** Esc 逐层退出：只应答自己这张卡，避免误拒别的对话挂起的卡 */
function onDecline(e: Event) {
  const id = (e as CustomEvent).detail?.id
  if (data.value && id === data.value.id) void decide(false)
}
onMounted(() => window.addEventListener('aivoice-decline-confirm', onDecline))
onUnmounted(() => window.removeEventListener('aivoice-decline-confirm', onDecline))
</script>

<template>
  <Transition name="cfbar">
    <div v-if="data" class="cfbar-wrap">
      <div class="cfbar">
        <!-- 左侧：类型图标 + 文件名（主）+ 覆盖/新建（次） -->
        <div class="cfbar-main">
          <span class="cfbar-icon"><Icon :name="data.cmd ? 'terminal' : 'edit'" :size="14" /></span>
          <div class="cfbar-info">
            <div class="cfbar-title">
              <span class="cfbar-kind">{{ kindLabel }}</span>
              <span class="cfbar-target" :title="target">{{ target }}</span>
            </div>
            <div class="cfbar-sub">{{ data.cmd ? data.ws : (data.exists ? t('覆盖已有文件 · 原 {n} 字节', { n: String(data.old_size || '?') }) : t('新建文件')) }}</div>
          </div>
        </div>

        <!-- 改动计数已移除：任务结束后输入栏的 Changed 胶囊会统一汇总，确认阶段不再重复展示 -->

        <!-- 右侧：拒绝 / 本次都允许 / 允许（Kimi Code 式三档） -->
        <div class="cfbar-actions">
          <button class="cfbar-reject" :disabled="busy" :title="t('拒绝并说明原因，让 AI 按反馈调整')" @click="openReject">
            <Icon name="close" :size="12" /> {{ t('拒绝') }}
          </button>
          <button class="cfbar-always" :disabled="busy" :title="t('本次会话内同类操作不再询问（重启应用后失效）')" @click="decide(true, true)">
            <Icon name="layers" :size="13" /> {{ busy ? t('处理中…') : t('本次都允许') }}
          </button>
          <button class="cfbar-allow" :disabled="busy" @click="decide(true)">
            <Icon name="check" :size="13" /> {{ busy ? t('处理中…') : t('允许') }}
          </button>
        </div>
      </div>
      <div v-if="rejectOpen" class="cfreject">
        <input
          v-model="rejectReason"
          type="text"
          :placeholder="t('为什么拒绝？AI 会按这个反馈改方案…')"
          @keydown.enter.prevent="rejectWithReason"
          @keydown.esc.prevent="rejectOpen = false"
        />
        <button :disabled="busy || !rejectReason.trim()" @click="rejectWithReason">{{ t('拒绝并反馈') }}</button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.cfbar-wrap {
  /* 与输入卡同宽、同一中心线（--composer-w 定义在 #composer，继承至此） */
  max-width: var(--composer-w, 800px);
  margin: 0 auto 8px;
  box-sizing: border-box;
  flex: none;
}

.cfbar {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 42px;
  padding: 6px 8px 6px 10px;
  border: 1px solid var(--border-strong, var(--line));
  border-radius: 9px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}

.cfbar-main {
  display: flex;
  align-items: center;
  gap: 9px;
  flex: 1 1 auto;
  min-width: 0;
}

.cfbar-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 8px;
  color: #fff;
  background: linear-gradient(100deg, #6c7bff, #9a6cff);
  box-shadow: 0 3px 10px -3px rgba(120, 110, 255, 0.5);
}

.cfbar-info {
  min-width: 0;
}

.cfbar-title {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}

.cfbar-kind {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}

.cfbar-target {
  font-size: 13px;
  font-weight: 500;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}

.cfbar-sub {
  margin-top: 1px;
  font-size: 11px;
  color: var(--txt-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cfreject {
  display: flex;
  gap: 6px;
  margin-top: 6px;
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--sheet);
}
.cfreject input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: var(--txt);
  font-size: 12px;
  outline: none;
}
.cfreject input:focus { border-color: var(--accent); }
.cfreject button {
  flex: none;
  padding: 0 11px;
  border: 1px solid var(--diff-del);
  border-radius: 6px;
  background: rgba(248, 81, 73, 0.1);
  color: var(--diff-del);
  font-size: 11.5px;
  cursor: pointer;
}
.cfreject button:disabled { opacity: 0.45; cursor: default; }

.cfbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.cfbar-reject,
.cfbar-always,
.cfbar-allow {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid transparent;
  white-space: nowrap;
  transition: opacity 0.15s, transform 0.12s, background 0.15s, color 0.15s, border-color 0.15s;
}

.cfbar-always {
  background: rgba(var(--accent-rgb), 0.1);
  color: var(--accent-text);
  border-color: rgba(var(--accent-rgb), 0.35);
}

.cfbar-always:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.18);
  border-color: rgba(var(--accent-rgb), 0.6);
}

.cfbar-reject {
  background: transparent;
  color: var(--txt-dim);
  border-color: var(--border-strong);
}

.cfbar-reject:hover {
  color: var(--txt);
  border-color: var(--txt-faint);
}

.cfbar-allow {
  color: #fff;
  background: linear-gradient(100deg, #6678ff, #8f6bff);
  box-shadow: 0 4px 14px -5px rgba(102, 120, 255, 0.6);
}

.cfbar-allow:hover:not(:disabled) {
  opacity: 0.9;
}

.cfbar-allow:active:not(:disabled) {
  transform: scale(0.97);
}

.cfbar-reject:disabled,
.cfbar-always:disabled,
.cfbar-allow:disabled {
  opacity: 0.5;
  cursor: default;
}

.cfbar-enter-active,
.cfbar-leave-active {
  transition: opacity 0.18s var(--ease, ease), transform 0.18s var(--ease, ease);
}

.cfbar-enter-from,
.cfbar-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
</style>
