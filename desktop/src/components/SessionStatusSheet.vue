<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../lib/i18n'

/** /status 会话状态浮层：模型 / 思考强度 / 权限 / 计划模式 / SWARM / 上下文 / 花费 / 会话 ID 一眼看清。
 *  纯展示：所有值由 Composer 传入（上下文用量等已有准确计算逻辑在 Composer 里）。 */
const props = defineProps<{
  model: string
  think: string
  perm: string
  plan: string
  ctxUsed: number
  ctxText: string
  ctxPct: number
  convId: string
}>()
const open = ref(false)
const emit = defineEmits<{ (e: 'close'): void }>()
function show() { open.value = true }
function hide() { open.value = false; emit('close') }
defineExpose({ show, hide })
</script>

<template>
  <Transition name="ss">
    <div v-if="open" class="ss-backdrop" @click="hide">
      <div class="ss" role="dialog" :aria-label="t('会话状态')" @click.stop>
        <div class="ss-head">
          <b>{{ t('会话状态') }}</b>
          <button class="ss-close" :aria-label="t('关闭')" @click="hide">×</button>
        </div>
        <div class="ss-body">
          <div class="ss-row"><span class="ss-k">{{ t('模型') }}</span><span class="ss-v">{{ props.model }}</span></div>
          <div class="ss-row"><span class="ss-k">{{ t('思考强度') }}</span><span class="ss-v ss-think">{{ props.think }}</span></div>
          <div class="ss-row"><span class="ss-k">{{ t('权限') }}</span><span class="ss-v ss-perm">{{ props.perm }}</span></div>
          <div class="ss-row"><span class="ss-k">{{ t('计划模式') }}</span><span class="ss-v">{{ props.plan }}</span></div>
          <div class="ss-row"><span class="ss-k">{{ t('SWARM 模式') }}</span><span class="ss-v">{{ t('关') }}</span></div>
          <div class="ss-row ss-ctx">
            <span class="ss-k">{{ t('上下文') }}</span>
            <div class="ss-ctx-box">
              <div class="ss-ctx-line">{{ props.ctxText }}</div>
              <div class="ss-bar"><i :style="{ width: props.ctxPct + '%' }" /></div>
            </div>
          </div>
          <div class="ss-row"><span class="ss-k">{{ t('花费') }}</span><span class="ss-v">—</span></div>
          <div class="ss-row"><span class="ss-k">{{ t('会话 ID') }}</span><span class="ss-v ss-id">{{ props.convId }}</span></div>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.ss-backdrop { position: fixed; inset: 0; z-index: var(--z-inbox); background: rgba(0,0,0,.35); display: flex; align-items: flex-start; justify-content: center; padding-top: 12vh; }
.ss { width: min(400px, calc(100vw - 40px)); background: var(--sheet); border: 1px solid var(--line); border-radius: 14px; box-shadow: var(--shadow-pop); overflow: hidden; }
.ss-head { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid var(--line); font-size: 14px; font-weight: 500; }
.ss-close { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 7px; color: var(--txt-faint); }
.ss-close:hover { background: var(--hover); color: var(--txt); }
.ss-body { padding: 10px 16px 16px; }
.ss-row { display: flex; align-items: flex-start; gap: 12px; min-height: 34px; padding: 6px 0; }
.ss-k { flex: none; width: 68px; color: var(--txt-faint); font-size: 12.5px; }
.ss-v { flex: 1; min-width: 0; color: var(--txt); font-size: 13px; overflow-wrap: anywhere; }
.ss-think { color: var(--accent-text); }
.ss-perm { color: #e0524d; }
.ss-id { font-family: var(--font-mono); font-size: 11.5px; color: var(--txt-dim); }
.ss-ctx-box { flex: 1; min-width: 0; }
.ss-ctx-line { font-size: 12.5px; color: var(--txt); margin-bottom: 7px; }
.ss-bar { height: 6px; border-radius: 4px; background: var(--muted); overflow: hidden; }
.ss-bar i { display: block; height: 100%; border-radius: 4px; background: var(--accent-text); transition: width .25s ease; }
.ss-enter-active, .ss-leave-active { transition: opacity .15s ease; }
.ss-enter-active .ss, .ss-leave-active .ss { transition: transform .18s var(--ease), opacity .15s; }
.ss-enter-from, .ss-leave-to { opacity: 0; }
.ss-enter-from .ss, .ss-leave-to .ss { transform: translateY(-8px) scale(.985); opacity: 0; }
</style>
