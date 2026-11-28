<script setup lang="ts">
import { computed } from 'vue'
import { state, ui, toast } from '../lib/state'
import { closeToolSheet, openModelSheet, openKbSheet, openFsSheet } from '../lib/api'
import { pickImages } from '../lib/images'
import { pickFiles } from '../lib/files'
import { useSheetDrag } from '../lib/sheetDrag'
import { activeModelMeta, fmtCtx } from '../lib/models'

const MODES = ['auto', 'on', 'off'] as const
const LABELS: Record<string, string> = { auto: '自动', on: '开', off: '关' }
const HINTS: Record<string, string> = {
  auto: '按问题自动判断是否需要搜索',
  on: '每次回答前都会先搜索',
  off: '不联网，只用模型自带知识',
}

const modelName = computed(() => state.cfg.model || '未配置')
const modelCtx = computed(() => fmtCtx(activeModelMeta().ctx))
function cycleSearch() {
  const i = MODES.indexOf(state.searchMode)
  state.searchMode = MODES[(i + 1) % 3]
  localStorage.setItem('aivoice.search', state.searchMode)
}

function toggleImageGen() {
  state.imageGen = !state.imageGen
  if (state.imageGen) state.toolsMode = false
  toast(state.imageGen ? '下一条消息将直接生图' : '已退出生图')
}

function toggleTools() {
  state.toolsMode = !state.toolsMode
  if (state.toolsMode) state.imageGen = false
  toast(state.toolsMode ? '工具调用已开启：模型自动决定搜索/生图' : '工具调用已关闭')
}

function toggleRealtime() {
  state.realtimeMode = !state.realtimeMode
  localStorage.setItem('aivoice.rt', state.realtimeMode ? '1' : '0')
  toast(state.realtimeMode ? '实时语音已开启：进入语音面板即全双工对话' : '实时语音已关闭，恢复按住说话')
}

function cycleVoiceLen() {
  state.voiceLen = state.voiceLen === 'detail' ? 'short' : 'detail'
  localStorage.setItem('aivoice.voicelen', state.voiceLen)
  toast(state.voiceLen === 'detail' ? '语音回答：详细（约400字内）' : '语音回答：简短（约120字内）')
}

function toggleStreamAsr() {
  state.streamAsr = !state.streamAsr
  localStorage.setItem('aivoice.sasr', state.streamAsr ? '1' : '0')
  toast(state.streamAsr ? '流式识别已开启：按住说话实时出字' : '流式识别已关闭')
}

function camera() {
  closeToolSheet()
  pickImages(true)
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

function toFs() {
  closeToolSheet()
  openFsSheet()
}

function toModel() {
  closeToolSheet()
  openModelSheet()
}

function sheetEl() {
  return document.getElementById('toolSheet')
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeToolSheet)
</script>

<template>
  <div id="toolSheet" class="sheet" :class="{ open: ui.toolSheet }" :inert="!ui.toolSheet">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closeToolSheet">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>工具</h2>
      <span style="width: 40px"></span>
    </div>
    <div class="tool-list">
      <button class="tool-row" :class="{ on: state.searchMode !== 'off' }" @click="cycleSearch">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z" /></svg>
        </span>
        <span class="txt"><b>联网搜索</b><small>{{ HINTS[state.searchMode] }}</small></span>
        <span class="state">{{ LABELS[state.searchMode] }}</span>
      </button>

      <button class="tool-row" :class="{ on: state.imageGen }" @click="toggleImageGen">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3" /><circle cx="9" cy="10" r="1.8" /><path d="M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5" /></svg>
        </span>
        <span class="txt"><b>生图（下一条）</b><small>直接调生图接口，不走对话模型</small></span>
        <span class="state">{{ state.imageGen ? '开' : '关' }}</span>
      </button>

      <button class="tool-row" :class="{ on: state.toolsMode }" @click="toggleTools">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4.5 4.5 0 0 0-6 5.6L3 17.6V21h3.4l5.7-5.7a4.5 4.5 0 0 0 5.6-6l-3 3-2.4-2.4z" /></svg>
        </span>
        <span class="txt"><b>工具调用</b><small>模型自动决定联网搜索 / 画图 / 设提醒 / 查你的资料库（需模型支持）</small></span>
        <span class="state">{{ state.toolsMode ? '开' : '关' }}</span>
      </button>

      <button class="tool-row" :class="{ on: state.realtimeMode }" @click="toggleRealtime">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 0 1 9 9M12 7a5 5 0 0 1 5 5M12 11.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1z" /><path d="M12 3a9 9 0 0 0 9 9" transform="rotate(180 12 12)" /><circle cx="12" cy="12" r="1.2" /></svg>
        </span>
        <span class="txt"><b>实时语音（实验）</b><small>全双工对话、说完即答、可随时打断</small></span>
        <span class="state">{{ state.realtimeMode ? '开' : '关' }}</span>
      </button>

      <button class="tool-row" :class="{ on: state.streamAsr }" @click="toggleStreamAsr">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3l-2 7h4l-6 11 1.5-8H7z" /></svg>
        </span>
        <span class="txt"><b>流式识别（实验）</b><small>按住说话实时出字，松开即发（需阶跃流式模型）</small></span>
        <span class="state">{{ state.streamAsr ? '开' : '关' }}</span>
      </button>

      <button class="tool-row" @click="cycleVoiceLen">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16M4 8h10M4 16h7" /></svg>
        </span>
        <span class="txt"><b>语音回答长度</b><small>{{ state.voiceLen === 'detail' ? '详细：先结论后展开（约400字内）' : '简短：一两句给结论（约120字内）' }}</small></span>
        <span class="state">{{ state.voiceLen === 'detail' ? '详细' : '简短' }}</span>
      </button>

      <button class="tool-row" @click="toKb">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4H6.5A2.5 2.5 0 0 0 4 6.5z" /><path d="M8 7.5h8M8 11.5h6" /></svg>
        </span>
        <span class="txt"><b>资料库（第二大脑）</b><small>上传/粘贴资料入库，对话里直接检索引用</small></span>
      </button>

      <button class="tool-row" @click="toFs">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M3 15l4.5-4.5L11 14l3-3 7 6" /><circle cx="8.5" cy="8.5" r="1.6" /></svg>
        </span>
        <span class="txt"><b>文件访问（扫码）</b><small>电脑开放文件夹生成二维码，手机扫码浏览/存入资料库</small></span>
      </button>

      <button class="tool-row" @click="camera">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.7l1.2-2h6.2l1.2 2h1.7A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5z" /><circle cx="12" cy="13" r="3.4" /></svg>
        </span>
        <span class="txt"><b>拍照</b><small>让 AI 看镜头里的东西</small></span>
      </button>

      <button class="tool-row" @click="gallery">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="8.5" cy="9.5" r="1.6" /><path d="M4 17l5-4.5 4 3.5 3-2.5 4 3.5" /></svg>
        </span>
        <span class="txt"><b>从相册选择</b><small>最多 4 张图片</small></span>
      </button>

      <button class="tool-row" @click="files">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h6" /></svg>
        </span>
        <span class="txt"><b>选择文件</b><small>PDF / Word / 表格 / 文本，最多 3 个</small></span>
      </button>

      <button class="tool-row" @click="toModel">
        <span class="ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="12" rx="3" /><path d="M8 3.5v3.5M16 3.5v3.5M7.5 13h.01M12 13h.01M16.5 13h.01" /></svg>
        </span>
        <span class="txt"><b>切换模型</b><small>上下文 {{ modelCtx }}</small></span>
        <span class="state" style="max-width: 38%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ modelName }}</span>
      </button>
    </div>
  </div>
</template>
