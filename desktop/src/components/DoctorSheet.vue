<script setup lang="ts">
import { t } from '../lib/i18n'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { ui } from '../lib/state'
import { doctor, type DoctorCheck } from '../lib/api'
import { localizeDoctorName, localizeDoctorDetail, localizeServerMessage } from '../lib/serverText'
import Icon from './Icon.vue'

/** /doctor 环境自检浮层（Claude Code 同款）：配置 / Key / 模型 / 工具链 / MCP / hooks 一眼看清。 */
const open = ref(false)
const loading = ref(false)
const checks = ref<DoctorCheck[]>([])
const error = ref('')
async function run() {
  open.value = true
  loading.value = true
  error.value = ''
  const r = await doctor()
  loading.value = false
  checks.value = r.checks || []
  error.value = r.error || ''
}
defineExpose({ run })

function onEscKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value && !e.isComposing) {
    e.preventDefault()
    e.stopImmediatePropagation()
    open.value = false
  }
}
watch(
  () => [ui.modelSheet, ui.settings, ui.toolSheet, ui.kbSheet, ui.fsSheet, ui.wsSheet],
  (vals) => { if (vals.some(Boolean)) open.value = false },
)
onMounted(() => window.addEventListener('keydown', onEscKey, true))
onUnmounted(() => window.removeEventListener('keydown', onEscKey, true))
</script>

<template>
  <div v-if="open" class="doc-backdrop" @click="open = false">
      <div class="doc" @click.stop>
        <div class="doc-head">
          <Icon name="wrench" :size="15" />
          <b>{{ t('环境自检 · doctor') }}</b>
          <button @click="open = false">×</button>
        </div>
        <div v-if="loading" class="doc-body doc-msg">{{ t('正在检查…') }}</div>
        <div v-else-if="error" class="doc-body doc-msg bad">{{ localizeServerMessage(error) }}</div>
        <div v-else class="doc-body">
          <div v-for="c in checks" :key="c.name" class="doc-row">
            <span class="doc-ico" :class="{ ok: c.ok }">{{ c.ok ? '✓' : '!' }}</span>
            <span class="doc-name">{{ localizeDoctorName(c.name) }}</span>
            <span class="doc-detail">{{ localizeDoctorDetail(c.detail) }}</span>
          </div>
        </div>
        <div class="doc-foot">{{ t('红色项需要处理后 AI 才能正常干活') }}</div>
      </div>
  </div>
</template>

<style scoped>
.doc-backdrop { position: fixed; inset: 0; z-index: var(--z-inbox); background: rgba(0,0,0,.35); display: flex; align-items: flex-start; justify-content: center; padding-top: 14vh; }
.doc { width: min(440px, calc(100vw - 40px)); border: 1px solid var(--line); border-radius: 14px; background: var(--sheet); box-shadow: var(--shadow-pop); overflow: hidden; }
.doc-head { display: flex; align-items: center; gap: 9px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
.doc-head > svg { color: var(--accent); }
.doc-head b { font-size: 13px; font-weight: 500; color: var(--txt); }
.doc-head button { margin-left: auto; font-size: 18px; color: var(--txt-faint); background: transparent; }
.doc-body { padding: 10px; max-height: 56vh; overflow-y: auto; }
.doc-msg { padding: 26px; text-align: center; color: var(--txt-faint); font-size: 12px; }
.doc-msg.bad { color: var(--diff-del); }
.doc-row { display: flex; align-items: center; gap: 10px; padding: 8px 6px; border-bottom: 1px solid var(--line); font-size: 12px; }
.doc-row:last-child { border-bottom: 0; }
.doc-ico { flex: none; width: 18px; height: 18px; display: flex; align-items: center; justify-content: center; border-radius: 50%; background: rgba(248,81,73,.12); color: var(--diff-del); font-size: 11px; }
.doc-ico.ok { background: rgba(63,185,80,.12); color: var(--diff-add); }
.doc-name { flex: none; min-width: 88px; color: var(--txt); }
.doc-detail { flex: 1; min-width: 0; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 11px; }
.doc-foot { padding: 9px 14px; border-top: 1px solid var(--line); font-size: 10.5px; color: var(--txt-faint); }
</style>
