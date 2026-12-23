<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { t } from '../lib/i18n'
import { abortCu, getCuStatus, setCuLive, type CuLiveEvent } from '../lib/api'
import { uiSound } from '../lib/sound'
import { toast, state } from '../lib/state'
import Icon from './Icon.vue'
import { cuActionLabel, dragLineGeometry, formatClock, toPercent, type CuMarkerPoint } from '../lib/cuOverlay'
import {
  cuVoice, isCuRealtimeModelConfigured, startCuVoice, stopCuVoice,
  answerCuConfirm, resumeCuVoice, toggleCuVoiceMute,
} from '../lib/cuVoice'

type LogRow = { id: number; ts: number; action: string; text: string; state: 'running' | 'ok' | 'fail'; ms?: number }

const status = ref<Record<string, any>>({ supported: true })
const running = ref(false)
const aborted = ref(false)
const paused = ref(false)
const frame = ref<{ image: string; point: CuMarkerPoint | null; w: number; h: number } | null>(null)
const liveText = ref('')
const logs = ref<LogRow[]>([])
const stopping = ref(false)
let rowSeq = 0
let statusTimer: number | undefined

const markerPos = computed(() => (frame.value?.point ? toPercent(frame.value.point.x, frame.value.point.y, frame.value.w, frame.value.h) : null))
const dragLine = computed(() => (frame.value?.point ? dragLineGeometry(frame.value.point, frame.value.w, frame.value.h) : null))
const markerKind = computed(() => frame.value?.point?.kind || '')

async function refreshStatus() {
  try {
    const s = await getCuStatus()
    if (s?.ok) {
      status.value = s
      running.value = !!s.active
      if (s.aborted_until && s.aborted_until > Date.now()) aborted.value = true
      if (s.takeover?.takeover && Date.now() - Number(s.takeover.takeover.at || 0) < 60000) paused.value = true
    }
  } catch { /* 服务重启中 */ }
}

async function onCuEvent(e: Event) {
  const ev = (e as CustomEvent).detail as CuLiveEvent
  if (!ev) return
  // 会话级隔离：切到新对话时清空上一对话留下的画面/日志/状态，面板只反映当前对话的桌面任务
  if (ev.phase === 'waiting' || ev.phase === 'waiting_human') {
    liveText.value = ev.detail || liveText.value
    logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: ev.action || 'wait', text: liveText.value, state: ev.phase === 'waiting_human' ? 'running' : 'ok' })
    logs.value = logs.value.slice(0, 40)
    return
  }
  if (ev.phase === 'aborted') {
    aborted.value = true
    paused.value = false
    running.value = false
    liveText.value = t('已急停，桌面控制权已归还')
    logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: 'stop', text: t('触发急停（{r}）', { r: ev.reason === 'hotkey' ? 'Ctrl+Alt+Esc' : t('面板按钮') }), state: 'fail' })
    logs.value = logs.value.slice(0, 40)
    return
  }
  if (ev.phase === 'paused') {
    paused.value = true
    running.value = false
    liveText.value = ev.summary || t('人工接管 · AI 已自动暂停')
    const row = logs.value.find((r) => r.state === 'running')
    if (row) { row.state = 'fail'; row.text = t('人工接管，已中断'); row.ms = ev.elapsed_ms }
    logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: ev.action || 'pause', text: t('检测到你操作了键鼠，AI 已自动暂停'), state: 'fail', ms: ev.elapsed_ms })
    logs.value = logs.value.slice(0, 40)
    if (ev.image) frame.value = { image: ev.image, point: null, w: status.value.screen_w || 2560, h: status.value.screen_h || 1600 }
    return
  }
  if (aborted.value && ev.phase === 'start') return
  if (ev.phase === 'frame') {
    if (ev.image) {
      const ox = ev.meta?.ox || 0
      const oy = ev.meta?.oy || 0
      const pt = ev.point as CuMarkerPoint | null
      frame.value = {
        image: ev.image,
        point: pt ? { ...pt, x: pt.x - ox, y: pt.y - oy } : null,
        w: ev.meta?.w || status.value.screen_w || 2560,
        h: ev.meta?.h || status.value.screen_h || 1600,
      }
    }
    return
  }
  if (ev.phase === 'resumed') {
    paused.value = false
    running.value = true
    liveText.value = ev.detail || t('人工验证已完成，自动继续任务')
    logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: ev.action || 'resume', text: liveText.value, state: 'ok' })
    logs.value = logs.value.slice(0, 40)
    return
  }
  if (ev.phase === 'start') {
    paused.value = false
    running.value = true
    liveText.value = ev.detail || cuActionLabel(ev.action || '')
    logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: ev.action || '', text: ev.detail || '', state: 'running' })
    logs.value = logs.value.slice(0, 40)
    return
  }
  if (ev.phase === 'done') {
    running.value = false
    liveText.value = ev.summary || liveText.value
    const row = logs.value.find((r) => r.state === 'running' && r.action === ev.action)
    if (row) {
      row.state = ev.ok === false ? 'fail' : 'ok'
      row.ms = ev.elapsed_ms
      row.text = ev.summary || row.text
    } else {
      logs.value.unshift({ id: ++rowSeq, ts: ev.ts || Date.now(), action: ev.action || '', text: ev.summary || '', state: ev.ok === false ? 'fail' : 'ok', ms: ev.elapsed_ms })
    }
    if (ev.image) {
      frame.value = {
        image: ev.image,
        point: ev.point as CuMarkerPoint | null,
        w: status.value.screen_w || 2560,
        h: status.value.screen_h || 1600,
      }
    } else if (ev.point) {
      frame.value = frame.value ? { ...frame.value, point: ev.point as CuMarkerPoint } : null
    }
  }
}

const voiceReady = computed(() => isCuRealtimeModelConfigured())
const voicePhaseLabel = computed(() => {
  if (cuVoice.pausedTakeover) return t('已让权暂停')
  switch (cuVoice.phase) {
    case 'connecting': return t('连接中…')
    case 'listening': return t('正在聆听')
    case 'thinking': return t('思考中')
    case 'speaking': return t('正在播报')
    case 'tool': return t('执行动作中')
    default: return t('待命')
  }
})

async function toggleVoice() {
  uiSound('tap')
  if (cuVoice.active || cuVoice.connecting) stopCuVoice()
  else await startCuVoice({ convId: String(state.activeId || '') })
}

function onVoiceConfirm(decision: 'once' | 'session' | 'reject') {
  uiSound('tap')
  answerCuConfirm(decision)
}

function onResumeVoice() {
  uiSound('tap')
  resumeCuVoice()
}

async function emergencyStop() {
  if (cuVoice.active || cuVoice.connecting) stopCuVoice()
  if (stopping.value) return
  stopping.value = true
  uiSound('tap')
  try {
    await abortCu('panel-button')
    aborted.value = true
    running.value = false
    liveText.value = t('已急停，桌面控制权已归还')
    toast(t('已急停：AI 桌面操作已终止'))
  } catch {
    toast(t('急停请求失败，请直接按 Ctrl+Alt+Esc'))
  } finally {
    stopping.value = false
  }
}

async function refreshFrame() {
  uiSound('tap')
  try {
    const r = await setCuLive(true, true)
    if (r?.active != null) running.value = r.active
  } catch { /* ignore */ }
}

function rearm() {
  aborted.value = false
  liveText.value = ''
}

function onShellAbort() {
  aborted.value = true
  running.value = false
  liveText.value = t('已急停，桌面控制权已归还')
}

// 会话级隔离：右侧面板是全局单例，切换对话时必须清掉上一对话留下的画面/日志/状态，
// 否则新对话会看到旧对话的 Recent actions 与画面，误以为共享/串线。
let panelConvId = ''
function resetForConversation() {
  if (cuVoice.active || cuVoice.connecting) stopCuVoice()
  logs.value = []
  frame.value = null
  running.value = false
  paused.value = false
  liveText.value = ''
  rowSeq = 0
}

onMounted(async () => {
  panelConvId = String(state.activeId || '')
  window.addEventListener('aivoice-cu', onCuEvent)
  try { (window as any).aivoiceShell?.onCuAbort?.(onShellAbort) } catch { /* 浏览器模式 */ }
  await refreshStatus()
  try {
    const r = await setCuLive(true)
    if (r?.frame?.image) {
      frame.value = { image: r.frame.image, point: r.frame.point as CuMarkerPoint | null, w: status.value.screen_w || 2560, h: status.value.screen_h || 1600 }
    }
  } catch { /* ignore */ }
  statusTimer = window.setInterval(() => {
    if (String(state.activeId || '') !== panelConvId) {
      panelConvId = String(state.activeId || '')
      resetForConversation()
    }
    refreshStatus()
  }, 1000)
})

onUnmounted(() => {
  stopCuVoice()
  window.removeEventListener('aivoice-cu', onCuEvent)
  if (statusTimer) window.clearInterval(statusTimer)
  void setCuLive(false).catch(() => {})
})
</script>

<template>
  <div class="cp">
    <!-- 状态条 -->
    <div class="cp-status">
      <span class="cp-dot" :class="{ live: running || cuVoice.active, stop: aborted, paused: paused && !aborted }"></span>
      <span class="cp-state">{{ aborted ? t('已急停') : cuVoice.active ? t('语音全双工操控中') : paused ? t('人工接管 · 已暂停') : running ? t('AI 操控中') : t('待命') }}</span>
      <span class="cp-flex"></span>
      <span class="cp-pid" :title="t('常驻 PowerShell 进程')">
        {{ status.daemon_running ? `daemon #${status.pid}` : t('daemon 未启动') }}
      </span>
    </div>
    <div v-if="paused && !aborted && !cuVoice.active" class="cp-takeover-tip">
      {{ t('检测到你操作了键鼠，AI 已自动让权暂停。在对话中回复「继续」即可恢复。') }}
    </div>

    <!-- 语音全双工实时操控（Skydive voice-live：边说边做、屏幕帧流、随时打断） -->
    <div class="cp-voice" :class="{ active: cuVoice.active }">
      <div class="cp-voice-head">
        <span class="cp-voice-title">
          <Icon name="mic" :size="13" />
          {{ t('语音实时操控') }}
        </span>
        <span v-if="cuVoice.active" class="cp-voice-phase">{{ voicePhaseLabel }}</span>
        <span class="cp-flex"></span>
        <button
          v-if="cuVoice.active"
          class="cp-voice-mini"
          :title="cuVoice.muted ? t('取消静音') : t('暂时闭麦')"
          @click="toggleCuVoiceMute"
        >{{ cuVoice.muted ? t('已闭麦') : t('闭麦') }}</button>
        <button class="cp-voice-btn" :class="{ stop: cuVoice.active || cuVoice.connecting }" @click="toggleVoice">
          {{ cuVoice.active ? t('结束语音') : cuVoice.connecting ? t('取消连接') : t('开始语音操控') }}
        </button>
      </div>
      <div v-if="!cuVoice.active && !cuVoice.connecting" class="cp-voice-hint">
        {{ voiceReady
          ? t('像实时搭档一样：你说话，AI 边看屏幕边操作，可随时开口打断。打字操控也可直接发消息。')
          : t('需先把千问 realtime 模型（如 qwen3.8-omni-flash-realtime）设为主模型或「视觉/图标定位模型」') }}
      </div>
      <template v-if="cuVoice.active || cuVoice.connecting">
        <div class="cp-voice-status">{{ cuVoice.phaseText || voicePhaseLabel }}<span v-if="cuVoice.muted"> · {{ t('麦克风已静音') }}</span></div>
        <div v-if="cuVoice.userText" class="cp-voice-line user">{{ t('你：') }}{{ cuVoice.userText }}</div>
        <div v-if="cuVoice.assistantText" class="cp-voice-line ai">{{ t('AI：') }}{{ cuVoice.assistantText }}</div>
        <div v-if="cuVoice.errorText" class="cp-voice-err">{{ cuVoice.errorText }}</div>
      </template>
      <div v-if="cuVoice.confirm" class="cp-voice-confirm">
        <div class="cp-voice-confirm-txt">{{ t('AI 请求执行桌面操作：') }}<b>{{ cuVoice.confirm.summary }}</b></div>
        <div class="cp-voice-confirm-btns">
          <button @click="onVoiceConfirm('once')">{{ t('本次允许') }}</button>
          <button class="primary" @click="onVoiceConfirm('session')">{{ t('本会话免确认') }}</button>
          <button class="danger" @click="onVoiceConfirm('reject')">{{ t('拒绝') }}</button>
        </div>
      </div>
      <div v-if="cuVoice.pausedTakeover" class="cp-voice-resume">
        <span>{{ t('检测到你操作了键鼠，AI 已暂停') }}</span>
        <button @click="onResumeVoice">{{ t('交还 AI 继续') }}</button>
      </div>
    </div>

    <!-- 大急停按钮 -->
    <div class="cp-stop-wrap">
      <button v-if="!aborted" class="cp-stop" :disabled="stopping" @click="emergencyStop">
        <Icon name="stop" :size="20" />
        <span class="cp-stop-main">
          <b>{{ t('急停 · 夺回控制权') }}</b>
          <small>{{ t('立即终止鼠标键盘接管与桌面任务') }}</small>
        </span>
        <kbd>Ctrl Alt Esc</kbd>
      </button>
      <div v-else class="cp-stopped">
        <Icon name="check" :size="18" />
        <div class="cp-stopped-txt">
          <b>{{ t('已停止桌面操控') }}</b>
          <small>{{ t('60 秒内 AI 的写操作会被拦截，发送新指令可恢复') }}</small>
        </div>
        <button class="cp-rearm" @click="rearm">{{ t('知道了') }}</button>
      </div>
    </div>

    <!-- 实时画面 -->
    <div class="cp-screen">
      <div class="cp-screen-head">
        <span>{{ t('实时画面') }}</span>
        <span class="cp-flex"></span>
        <span v-if="frame?.point" class="cp-coord">({{ frame.point.x }}, {{ frame.point.y }})</span>
        <button class="cp-refresh" :title="t('刷新当前画面')" @click="refreshFrame"><Icon name="refresh" :size="12" /></button>
      </div>
      <div class="cp-viewport">
        <img v-if="frame" :src="frame.image" :alt="t('屏幕截图')" class="cp-img" />
        <div v-else class="cp-empty">
          <Icon name="monitor" :size="30" />
          <b>{{ t('等待桌面操控') }}</b>
          <p>{{ t('让 AI 截图、点击或填表单时，这里实时回显画面与点击位置') }}</p>
        </div>

        <template v-if="frame && frame.point">
          <div
            v-if="dragLine"
            class="cp-drag-line"
            :style="{ left: dragLine.left, top: dragLine.top, width: dragLine.width, transform: `rotate(${dragLine.angleDeg}deg)` }"
          ></div>
          <div
            :key="`${frame.point.x}-${frame.point.y}-${frame.image.length}`"
            class="cp-marker"
            :class="[markerKind]"
            :style="markerPos!"
          >
            <span class="cp-ripple"></span>
            <span class="cp-cross"></span>
          </div>
        </template>
        <div v-if="frame" class="cp-hud">
          <span class="cp-hud-dot" :class="{ live: running }"></span>
          <span class="cp-hud-txt">{{ liveText || t('画面已同步') }}</span>
        </div>
      </div>
    </div>

    <!-- 最近操作 -->
    <div class="cp-log-head">
      <span>{{ t('最近操作') }}</span>
      <span class="cp-key-hint">Ctrl+Alt+Esc {{ t('全局急停') }}</span>
    </div>
    <div class="cp-logs">
      <div v-if="!logs.length" class="cp-log-none">{{ t('还没有操作记录') }}</div>
      <div v-for="row in logs" :key="row.id" class="cp-row" :class="row.state">
        <span class="cp-row-ico">
          <Icon v-if="row.state === 'ok'" name="check" :size="12" />
          <Icon v-else-if="row.state === 'fail'" name="close" :size="12" />
          <span v-else class="cp-spin"></span>
        </span>
        <span class="cp-row-badge">{{ cuActionLabel(row.action) }}</span>
        <span class="cp-row-text" :title="row.text">{{ row.text }}</span>
        <span v-if="row.ms != null" class="cp-row-ms">{{ row.ms }}ms</span>
        <span class="cp-row-time">{{ formatClock(row.ts) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cp {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  background: var(--surface);
}
.cp-status {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px 6px;
  font-size: 12px;
  color: var(--txt-dim);
}
.cp-flex { flex: 1; }
.cp-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--txt-faint);
}
.cp-dot.live {
  background: #22c55e;
  box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.18);
  animation: cp-pulse 1.2s ease-in-out infinite;
}
.cp-dot.stop { background: #ef4444; }
.cp-dot.paused { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18); }
.cp-takeover-tip {
  flex: none;
  margin: 0 12px 8px;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 1.45;
  color: #b45309;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.28);
}
@keyframes cp-pulse {
  50% { opacity: 0.45; }
}
.cp-state { font-weight: 600; color: var(--txt); }
.cp-pid {
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  color: var(--txt-faint);
}

/* 语音全双工卡片 */
.cp-voice {
  margin: 0 12px 10px;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: rgba(var(--w-rgb), 0.03);
}
.cp-voice.active { border-color: rgba(34, 197, 94, 0.4); background: rgba(34, 197, 94, 0.05); }
.cp-voice-head { display: flex; align-items: center; gap: 6px; }
.cp-voice-title { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 600; color: var(--txt); }
.cp-voice-phase { font-size: 11px; color: #16a34a; }
.cp-voice-mini {
  font-size: 10.5px; padding: 2px 6px; border-radius: 5px;
  border: 1px solid var(--line); color: var(--txt-dim);
}
.cp-voice-btn {
  font-size: 11px; font-weight: 600; padding: 4px 9px; border-radius: 6px;
  background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text, var(--accent));
  border: 1px solid rgba(var(--accent-rgb), 0.28); cursor: pointer;
}
.cp-voice-btn.stop { background: rgba(239, 68, 68, 0.12); color: #ef4444; border-color: rgba(239, 68, 68, 0.3); }
.cp-voice-hint { margin-top: 6px; font-size: 11px; line-height: 1.5; color: var(--txt-faint); }
.cp-voice-status { margin-top: 6px; font-size: 11px; color: #16a34a; }
.cp-voice-line { margin-top: 4px; font-size: 11px; line-height: 1.45; color: var(--txt); word-break: break-word; }
.cp-voice-line.user { color: var(--txt-dim); }
.cp-voice-err { margin-top: 4px; font-size: 11px; color: #ef4444; }
.cp-voice-confirm { margin-top: 8px; padding: 7px; border-radius: 7px; background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3); }
.cp-voice-confirm-txt { font-size: 11px; color: var(--txt); line-height: 1.4; }
.cp-voice-confirm-btns { display: flex; gap: 5px; margin-top: 6px; }
.cp-voice-confirm-btns button {
  flex: 1; font-size: 11px; padding: 4px 6px; border-radius: 5px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer;
}
.cp-voice-confirm-btns button.primary { background: rgba(34, 197, 94, 0.15); color: #16a34a; border-color: rgba(34, 197, 94, 0.35); }
.cp-voice-confirm-btns button.danger { color: #ef4444; }
.cp-voice-resume { margin-top: 6px; display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: #b45309; }
.cp-voice-resume button { font-size: 11px; padding: 3px 8px; border-radius: 5px; background: rgba(245, 158, 11, 0.18); color: #b45309; cursor: pointer; }

/* 大急停按钮 */
.cp-stop-wrap { flex: none; padding: 8px 12px 10px; }
.cp-stop {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px;
  border-radius: 12px;
  border: 1px solid rgba(239, 68, 68, 0.55);
  background: linear-gradient(135deg, rgba(239, 68, 68, 0.22), rgba(185, 28, 28, 0.14));
  color: #fca5a5;
  text-align: left;
  cursor: pointer;
  transition: transform 0.12s, background 0.15s, box-shadow 0.15s;
}
.cp-stop:hover:not(:disabled) {
  background: linear-gradient(135deg, rgba(239, 68, 68, 0.34), rgba(185, 28, 28, 0.22));
  box-shadow: 0 4px 18px rgba(239, 68, 68, 0.18);
}
.cp-stop:active:not(:disabled) { transform: scale(0.985); }
.cp-stop-main { flex: 1; display: flex; flex-direction: column; gap: 2px; }
.cp-stop-main b { font-size: 13.5px; color: #fecaca; letter-spacing: 0.01em; }
.cp-stop-main small { font-size: 11px; color: rgba(254, 202, 202, 0.72); }
.cp-stop kbd {
  padding: 3px 6px;
  border-radius: 6px;
  border: 1px solid rgba(248, 113, 113, 0.4);
  background: rgba(0, 0, 0, 0.22);
  color: #fecaca;
  font-size: 10px;
  font-family: var(--font-mono, monospace);
  white-space: nowrap;
}
.cp-stopped {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid rgba(34, 197, 94, 0.35);
  background: rgba(34, 197, 94, 0.08);
  color: #4ade80;
}
.cp-stopped-txt { flex: 1; display: flex; flex-direction: column; gap: 2px; }
.cp-stopped-txt b { font-size: 12.5px; color: var(--txt); }
.cp-stopped-txt small { font-size: 10.5px; color: var(--txt-dim); }
.cp-rearm {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid var(--line);
  color: var(--txt-dim);
  font-size: 11px;
}
.cp-rearm:hover { background: rgba(var(--w-rgb), 0.08); color: var(--txt); }

/* 实时画面 */
.cp-screen { flex: none; padding: 0 12px 10px; }
.cp-screen-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt-dim);
}
.cp-coord { font-family: var(--font-mono, monospace); font-size: 10.5px; color: var(--txt-faint); }
.cp-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: 4px;
  border-radius: 5px;
  color: var(--txt-faint);
}
.cp-refresh:hover { background: rgba(var(--w-rgb), 0.08); color: var(--txt); }
.cp-viewport {
  position: relative;
  aspect-ratio: 16 / 10;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  background:
    linear-gradient(45deg, rgba(var(--w-rgb), 0.04) 25%, transparent 25%) 0 0 / 16px 16px,
    linear-gradient(-45deg, rgba(var(--w-rgb), 0.04) 25%, transparent 25%) 0 0 / 16px 16px,
    rgba(0, 0, 0, 0.18);
}
.cp-img { width: 100%; height: 100%; object-fit: contain; display: block; }
.cp-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 20px;
  text-align: center;
  color: var(--txt-faint);
}
.cp-empty b { font-size: 12.5px; color: var(--txt-dim); }
.cp-empty p { margin: 0; font-size: 11px; line-height: 1.6; max-width: 240px; }

.cp-marker {
  position: absolute;
  width: 0;
  height: 0;
  pointer-events: none;
}
.cp-cross {
  position: absolute;
  left: -7px;
  top: -7px;
  width: 14px;
  height: 14px;
  border: 2px solid #ff3b30;
  border-radius: 50%;
  background: rgba(255, 59, 48, 0.35);
  box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85);
}
.cp-ripple {
  position: absolute;
  left: -7px;
  top: -7px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid #ff3b30;
  animation: cp-ripple 1.4s ease-out infinite;
}
.cp-marker.move .cp-ripple,
.cp-marker.cursor .cp-ripple { animation: none; opacity: 0.35; }
@keyframes cp-ripple {
  0% { transform: scale(1); opacity: 0.9; }
  100% { transform: scale(3.6); opacity: 0; }
}
.cp-drag-line {
  position: absolute;
  height: 0;
  border-top: 2px dashed #3b82f6;
  transform-origin: 0 50%;
  pointer-events: none;
}
.cp-hud {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  background: linear-gradient(transparent, rgba(0, 0, 0, 0.72));
  color: rgba(255, 255, 255, 0.9);
  font-size: 10.5px;
}
.cp-hud-dot { width: 5px; height: 5px; border-radius: 50%; background: #94a3b8; }
.cp-hud-dot.live { background: #22c55e; }
.cp-hud-txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 最近操作 */
.cp-log-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 14px 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt-dim);
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.cp-key-hint { font-size: 10px; font-weight: 400; color: var(--txt-faint); font-family: var(--font-mono, monospace); }
.cp-logs { padding: 0 10px 12px; display: flex; flex-direction: column; gap: 2px; }
.cp-log-none { padding: 10px 6px; font-size: 11.5px; color: var(--txt-faint); text-align: center; }
.cp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 11px;
}
.cp-row:hover { background: rgba(var(--w-rgb), 0.05); }
.cp-row-ico { width: 14px; flex: none; display: inline-flex; justify-content: center; color: #22c55e; }
.cp-row.fail .cp-row-ico { color: #ef4444; }
.cp-spin {
  width: 10px; height: 10px;
  border: 1.5px solid rgba(var(--accent-rgb), 0.3);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: cp-rot 0.8s linear infinite;
}
@keyframes cp-rot { to { transform: rotate(360deg); } }
.cp-row-badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt-dim);
  font-size: 10px;
}
.cp-row-text {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--txt);
}
.cp-row-ms { flex: none; font-family: var(--font-mono, monospace); font-size: 10px; color: var(--accent-text); }
.cp-row-time { flex: none; font-family: var(--font-mono, monospace); font-size: 10px; color: var(--txt-faint); }
</style>
