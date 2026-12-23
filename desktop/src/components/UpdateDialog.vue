<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, ref, watch } from 'vue'
import { upd, startDownload, skipThisVersion, installLater, installNow, setAutoUpdate } from '../lib/updater'
import UiModal from './ui/UiModal.vue'

/**
 * 更新弹窗（Kimi Code 式两步）：
 *   available → 「发现新版本 vX」：更新内容 + 本次跳过 / 下载并更新
 *   downloading → 同一个弹窗原地变成进度条（不闪、不跳设置页）
 *   ready → 「vX 已就绪」：下次启动 / 立即重启
 * 两个弹窗底部都有「以后自动下载并安装更新」勾选框。
 */

const busy = ref(false)

const isReady = computed(() => upd.status === 'ready' || upd.dialog === 'ready')
const isDownloading = computed(() => upd.status === 'downloading')
const title = computed(() => (isReady.value ? t('v{version} 已就绪', { version: String(upd.version) }) : t('发现新版本 v{version}', { version: String(upd.version) })))
const dateLine = computed(() => {
  const d = (upd.date || '').slice(0, 10).replace(/-/g, '/')
  return t('{released}当前版本 v{version}', { released: d ? t('发布于 {d} · ', { d }) : '', version: String(upd.currentVersion || '—') })
})

/** 把 Release body 精简成弹窗能看的几行：只留小标题和列表项；
 *  发版脚本默认写的「安装 / 已装旧版」段落不是更新内容，跳过。 */
const notes = computed(() => {
  const raw = (upd.notes || '').trim()
  const fallback = [{ kind: 'text' as const, text: t('本次更新优化了稳定性与体验，修复了若干已知问题。') }]
  if (!raw) return fallback
  const out: { kind: 'h' | 'li' | 'text'; text: string }[] = []
  let skipSection = false
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    const m = t.match(/^#{1,4}\s+(.*)$/)
    if (m) {
      const h = m[1].replace(/^AI\s*语音助手\s*v?[\d.]*.*$/i, '').trim()
      skipSection = /^(安装|已装旧版|完整安装包|下载)/.test(h)
      if (h && !skipSection) out.push({ kind: 'h', text: h })
      continue
    }
    if (skipSection) continue
    const li = t.match(/^[-*+]\s+(.*)$/) || t.match(/^\d+[.)]\s+(.*)$/)
    if (li) {
      out.push({ kind: 'li', text: li[1].trim() })
      continue
    }
    out.push({ kind: 'text', text: t })
  }
  return out.length ? out : fallback
})

const speed = computed(() => {
  const b = upd.speed || 0
  return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`
})

async function onPrimary() {
  if (isDownloading.value || busy.value) return
  if (isReady.value) {
    await installNow()
    return
  }
  busy.value = true
  try {
    await startDownload()
  } finally {
    busy.value = false
  }
}

function onSecondary() {
  if (isReady.value) installLater()
  else skipThisVersion()
}

function onAuto(v: unknown) {
  setAutoUpdate(!!v)
}

watch(
  () => upd.dialog,
  (open) => {
    if (open) busy.value = false
  },
)
</script>

<template>
  <UiModal
    :open="!!upd.dialog"
    :width="660"
    :dim="0.55"
    closable
    :dismissible="!isDownloading"
    z="calc(var(--z-modal) + 60)"
    :label="title"
    class="upd-modal"
    @close="upd.dialog = ''"
  >
    <div class="upd-head">
      <div class="upd-title">{{ title }}</div>
      <div class="upd-meta">{{ dateLine }}</div>
    </div>

    <div class="upd-rule" />

    <div class="upd-body">
      <div class="upd-label">{{ t('更新内容') }}</div>
      <div class="upd-notes">
        <template v-for="(n, i) in notes" :key="i">
          <div v-if="n.kind === 'h'" class="upd-h">{{ n.text }}</div>
          <div v-else-if="n.kind === 'li'" class="upd-li"><span class="upd-dot">•</span>{{ n.text }}</div>
          <div v-else class="upd-text">{{ n.text }}</div>
        </template>
      </div>

      <div v-if="isDownloading" class="upd-progress">
        <div class="upd-progress-top">
          <span>{{ upd.stage || t('正在下载安装包') }}</span>
          <span>{{ upd.percent }}% <em v-if="upd.speed">· {{ speed }}</em></span>
        </div>
        <div class="upd-bar"><i :style="{ width: upd.percent + '%' }" /></div>
      </div>
      <div v-else-if="upd.error" class="upd-error">{{ upd.error }}</div>
    </div>

    <div class="upd-foot">
      <div class="upd-actions">
        <button type="button" class="upd-btn ghost" @click="onSecondary">
          {{ isReady ? t('下次启动') : t('本次跳过') }}
        </button>
        <button type="button" class="upd-btn primary" :disabled="isDownloading || busy" @click="onPrimary">
          {{ isReady ? t('立即重启') : isDownloading ? t('下载中…') : t('下载并更新') }}
        </button>
      </div>
      <label class="upd-auto">
        <input type="checkbox" :checked="upd.auto" @change="onAuto(($event.target as HTMLInputElement).checked)" />
        <span>{{ t('以后自动下载并安装更新') }}</span>
      </label>
    </div>
  </UiModal>
</template>

<style scoped>
.upd-modal {
  --ui-modal-pad: 0;
  --ui-modal-radius: 14px;
}
.upd-head {
  padding: 26px 28px 0;
}
.upd-title {
  font-size: 21px;
  font-weight: 800;
  letter-spacing: -0.3px;
  color: var(--txt);
}
.upd-meta {
  margin-top: 9px;
  font-size: 12.5px;
  color: var(--txt-faint);
}
.upd-rule {
  margin: 18px 28px 0;
  border-top: 1px solid var(--line);
}
.upd-body {
  padding: 18px 28px 0;
  max-height: min(46vh, 420px);
  overflow: auto;
}
.upd-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--txt-faint);
  margin-bottom: 10px;
}
.upd-notes {
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--txt-dim);
}
.upd-h {
  margin: 14px 0 4px;
  font-size: 13px;
  font-weight: 800;
  color: var(--txt);
}
.upd-h:first-child {
  margin-top: 0;
}
.upd-li {
  display: flex;
  gap: 8px;
  padding-left: 2px;
}
.upd-dot {
  flex: none;
  color: var(--txt-faint);
}
.upd-text {
  margin: 4px 0;
}
.upd-progress {
  margin-top: 18px;
}
.upd-progress-top {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--txt-dim);
  margin-bottom: 7px;
}
.upd-progress-top em {
  font-style: normal;
  color: var(--txt-faint);
}
.upd-bar {
  height: 6px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(var(--w-rgb), 0.1);
}
.upd-bar i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.25s var(--ease-out, ease-out);
}
.upd-error {
  margin-top: 14px;
  font-size: 12px;
  color: #e06c75;
}
.upd-foot {
  padding: 22px 28px 24px;
}
.upd-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.upd-btn {
  min-width: 92px;
  height: 34px;
  border-radius: 9px;
  padding: 0 15px;
  font-size: 12.5px;
  font-weight: 700;
  transition:
    background-color 0.15s,
    transform 0.1s;
}
.upd-btn:active {
  transform: scale(0.97);
}
.upd-btn.ghost {
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.06);
}
.upd-btn.ghost:hover {
  background: rgba(var(--w-rgb), 0.12);
  color: var(--txt);
}
.upd-btn.primary {
  color: var(--btn-primary-fg, #fff);
  background: var(--accent);
}
.upd-btn.primary:hover {
  filter: brightness(1.08);
}
.upd-btn.primary:disabled {
  opacity: 0.55;
  cursor: default;
}
.upd-auto {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 7px;
  margin-top: 14px;
  font-size: 12px;
  color: var(--txt-faint);
  cursor: pointer;
  user-select: none;
}
.upd-auto input {
  width: 14px;
  height: 14px;
  accent-color: var(--accent);
  cursor: pointer;
}
</style>
