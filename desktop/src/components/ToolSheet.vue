<script setup lang="ts">
import { t } from '../lib/i18n'
import { state, ui, toast } from '../lib/state'
import { closeToolSheet, openKbSheet } from '../lib/api'
import { pickImages } from '../lib/images'
import { pickFiles } from '../lib/files'
import UiSheet from './ui/UiSheet.vue'
import UiListRow from './ui/UiListRow.vue'

function toggleImageGen() {
  state.imageGen = !state.imageGen
  if (state.imageGen) {
    state.toolsMode = false
    localStorage.setItem('aivoice.tools', '0')
  }
  toast(state.imageGen ? t('下一条消息将直接生图') : t('已退出生图'))
}

function gallery() {
  closeToolSheet()
  pickImages(false)
}

function files() {
  closeToolSheet()
  pickFiles()
}

function toKb() {
  closeToolSheet()
  openKbSheet()
}
</script>

<template>
  <UiSheet id="toolSheet" :open="ui.toolSheet" :title="t('工具')" bare @close="closeToolSheet">
    <div class="tool-list">
      <UiListRow as="button" size="lg" @click="gallery">
        <template #icon>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="8.5" cy="9.5" r="1.6" /><path d="M4 17l5-4.5 4 3.5 3-2.5 4 3.5" /></svg>
        </template>
        <b class="t">{{ t('选择图片') }}</b>
        <small class="s">{{ t('最多 4 张，AI 直接看图') }}</small>
      </UiListRow>

      <UiListRow as="button" size="lg" @click="files">
        <template #icon>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h6" /></svg>
        </template>
        <b class="t">{{ t('选择文件') }}</b>
        <small class="s">{{ t('PDF / Word / 表格 / 文本，最多 3 个') }}</small>
      </UiListRow>

      <UiListRow size="lg" :press="false" class="search-info" aria-disabled="true">
        <template #icon>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z" /></svg>
        </template>
        <b class="t">{{ t('联网·自动') }}</b>
        <small class="s">{{ t('由模型按需要决定是否联网搜索') }}</small>
        <template #trailing><span class="state">{{ t('自动') }}</span></template>
      </UiListRow>

      <UiListRow as="button" size="lg" :on="state.imageGen" @click="toggleImageGen">
        <template #icon>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3" /><circle cx="9" cy="10" r="1.8" /><path d="M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5" /></svg>
        </template>
        <b class="t">{{ t('生图（下一条）') }}</b>
        <small class="s">{{ t('直接调生图接口，不走对话模型') }}</small>
        <template #trailing><span class="state">{{ state.imageGen ? t('state.on') : t('state.off') }}</span></template>
      </UiListRow>

      <UiListRow as="button" size="lg" @click="toKb">
        <template #icon>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4H6.5A2.5 2.5 0 0 0 4 6.5z" /><path d="M8 7.5h8M8 11.5h6" /></svg>
        </template>
        <b class="t">{{ t('资料库（第二大脑）') }}</b>
        <small class="s">{{ t('上传/粘贴资料入库，对话里直接检索引用') }}</small>
      </UiListRow>
    </div>
  </UiSheet>
</template>

<style scoped>
.search-info {
  --ui-row-cursor: default;
  --ui-row-bg-hover: transparent;
}
/* 行骨架在 UiListRow，这里只管行里的文字 */
.t {
  font-size: 15px;
  font-weight: 500;
  line-height: 1.25;
}
.s {
  font-size: 12px;
  color: var(--txt-faint);
  margin-top: 2px;
}
.state {
  font-size: 12.5px;
}
</style>
