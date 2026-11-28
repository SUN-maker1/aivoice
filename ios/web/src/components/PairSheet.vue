<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { state, ui, toast } from '../lib/state'
import { closePairSheet, loadServerInfo, pairDevices, withToken, type PairDevice } from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'

const info = ref<{ lan: string[] } | null>(null)
const publicUrl = ref(localStorage.getItem('aivoice.publicUrl') || '')
const copied = ref(false)
const devices = ref<PairDevice[]>([])
let pollTimer: ReturnType<typeof setInterval> | null = null

/** 配对地址候选：局域网 → 公网（隧道）→ 当前页面（与文件分享二维码同一套逻辑） */
const baseList = computed(() => {
  const out: { key: string; label: string; url: string }[] = []
  for (const u of info.value?.lan || []) out.push({ key: 'lan:' + u, label: '局域网', url: u })
  const pu = publicUrl.value.trim().replace(/\/+$/, '')
  if (pu && /^https?:\/\//i.test(pu)) out.push({ key: 'pub:' + pu, label: '公网', url: pu })
  if (
    !location.host.startsWith('127.') &&
    !location.host.startsWith('localhost') &&
    !/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)
  ) {
    out.push({ key: 'origin', label: '当前页面', url: location.origin })
  }
  return out
})
const baseKey = ref('')
const activeBase = computed(() => {
  const list = baseList.value
  if (baseKey.value && list.some((b) => b.key === baseKey.value)) return list.find((b) => b.key === baseKey.value)!
  return list[0] || null
})

/** 手机扫码打开的链接：口令直接带上（boot.ts 自动存入 localStorage），#ws 直达工作区面板 */
const pairUrl = computed(() =>
  activeBase.value && state.accessToken
    ? activeBase.value.url + '/?token=' + encodeURIComponent(state.accessToken) + '#ws'
    : '',
)
const qrSrc = computed(() =>
  pairUrl.value ? withToken('/api/qr?text=' + encodeURIComponent(pairUrl.value) + '&box=8') : '',
)

async function refreshDevices() {
  devices.value = await pairDevices()
}

function savePublicUrl() {
  localStorage.setItem('aivoice.publicUrl', publicUrl.value.trim())
  toast(publicUrl.value.trim() ? '公网地址已记住' : '公网地址已清空')
}

async function copyUrl() {
  if (!pairUrl.value) return
  try {
    await navigator.clipboard.writeText(pairUrl.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
    toast('链接已复制')
  } catch {
    toast('复制失败，请手动选择')
  }
}

watch(
  () => ui.pair,
  (open) => {
    if (open) {
      void loadServerInfo().then((i) => (info.value = i))
      void refreshDevices()
      if (!pollTimer) pollTimer = setInterval(() => void refreshDevices(), 10000)
    } else if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  },
)

function sheetEl() {
  return document.getElementById('pairSheet')
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closePairSheet)
</script>

<template>
  <div id="pairSheet" class="sheet" :class="{ open: ui.pair }" :inert="!ui.pair">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closePairSheet">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>手机连接</h2>
      <span style="width: 40px"></span>
    </div>

    <div class="pair-body">
      <p class="pair-lead">
        用手机「相机 / 微信扫一扫」扫下面的码，手机浏览器会自动打开本服务并带上访问口令——免手动输入。
      </p>

      <div v-if="baseList.length" class="pair-bases">
        <button
          v-for="b in baseList"
          :key="b.key"
          class="pair-chip"
          :class="{ on: activeBase?.key === b.key }"
          @click="baseKey = b.key"
        >
          {{ b.label }}
        </button>
      </div>
      <div v-if="activeBase?.key === 'pub'" class="pair-row">
        <input
          v-model="publicUrl"
          type="text"
          placeholder="公网地址，如 https://xxx.trycloudflare.com"
          autocapitalize="off"
          spellcheck="false"
          @change="savePublicUrl"
        />
        <button class="pair-mini" @click="savePublicUrl">记住</button>
      </div>

      <img v-if="qrSrc" class="pair-qr" :src="qrSrc" alt="配对二维码" />
      <div v-else class="pair-none">
        还没有可用地址：局域网扫码需手机与电脑连同一 Wi-Fi；语音录制请先启动隧道（tunnel.bat）再选「公网」。
      </div>
      <div class="pair-url">{{ pairUrl }}</div>
      <div class="pair-row">
        <button class="pair-mini" @click="copyUrl">{{ copied ? '已复制' : '复制链接' }}</button>
      </div>

      <div class="pair-sec">已关联设备</div>
      <div v-if="devices.length" class="pair-devs">
        <div v-for="(d, i) in devices" :key="d.name + i" class="pair-dev">
          <span class="dot" :class="{ on: d.online }"></span>
          <span class="n">{{ d.name }}</span>
          <span class="s">{{ d.online ? '在线' : '刚刚在线' }}</span>
        </div>
      </div>
      <div v-else class="pair-empty">还没有设备关联。手机扫码后这里会显示设备与在线状态。</div>

      <p class="pair-tip">
        扫码后手机会自动打开工作区面板：选一个电脑上的文件夹绑定为工作区，再发消息就能让 AI
        读改这台电脑上的代码。语音输入请优先扫「公网」（隧道）地址——浏览器只在 HTTPS 下允许录音。
      </p>
    </div>
  </div>
</template>

<style scoped>
.pair-body {
  padding: 6px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  overflow-y: auto;
}
.pair-lead {
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--txt-dim);
  margin: 4px 0 10px;
}
.pair-bases {
  display: flex;
  gap: 6px;
  margin-bottom: 10px;
}
.pair-chip {
  height: 28px;
  padding: 0 12px;
  border-radius: 14px;
  font-size: 12px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.pair-chip.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
  border-color: transparent;
}
.pair-row {
  display: flex;
  gap: 6px;
  margin: 8px 0;
}
.pair-row input {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border-radius: 9px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface);
  border: 1px solid var(--line);
  outline: none;
}
.pair-mini {
  flex: none;
  height: 34px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: 12.5px;
  color: var(--txt);
  background: var(--surface);
  border: 1px solid var(--line);
}
.pair-qr {
  width: 210px;
  height: 210px;
  display: block;
  margin: 6px auto 4px;
  background: #fff;
  border-radius: 10px;
  padding: 8px;
}
.pair-none {
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
  background: var(--surface);
  border: 1px dashed var(--line);
  border-radius: 10px;
  padding: 12px;
  margin: 6px 0;
}
.pair-url {
  font-size: 11px;
  color: var(--txt-faint);
  word-break: break-all;
  text-align: center;
  margin: 2px 0 8px;
}
.pair-sec {
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--txt-faint);
  margin: 14px 0 6px;
}
.pair-devs {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pair-dev {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.pair-dev .dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.pair-dev .dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(16, 163, 127, 0.15);
}
.pair-dev .n {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pair-dev .s {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.pair-empty {
  font-size: 12px;
  color: var(--txt-faint);
  padding: 8px 2px;
}
.pair-tip {
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--txt-faint);
  margin-top: 14px;
}
</style>
